// The mutation step: a SINGLE agent makes one focused change. It reads the incumbent skill and the
// rendered change history (so it learns from prior kept/rejected attempts), edits the skill in place,
// and reports a JSON {summary, reasoning} describing what it changed and why. Driven by the mutator
// binary behind SKILL_EVAL_MUTATOR_BIN (a deterministic fake for tests, or claude-mutator.mjs which
// drives `claude -p` for real).
//
// CONTAINMENT (design §7): everything the mutator may read or write is staged HOST-SIDE into one
// per-mutate container before the agent spawns — the agent is never handed a path outside it, so a
// sandbox needs exactly one bind and the readable surface is an explicit allowlist, not a "do not
// look" instruction. The skill subdir is the ONLY writable tree; every staged reference is a
// disposable read-only COPY (a misdirected write fails loudly and can never corrupt the genome
// store or data/solve originals). The commit and the reference critic read ONLY <container>/skill.
//
//   <container>/
//     skill/                  the base parent genome, copied in — the agent's cwd; what commits
//     refs/parent-N/          read-only copies of additional merge parents (population crossover)
//     solve/task-<t>.jsonl    read-only copies of the solve-phase transcripts named in the briefing
//     evidence/current/…      read-only rollouts of the genome this candidate mutates (all tasks/reps),
//                             plus INDEX.md, the per-replicate score table
//     evidence/attempts/…     read-only rollouts of each trained past attempt (round-K/)
//     history/ledger.md       the full compact attempt log; history/round-K.diff — per-round diffs;
//                             history/parent-2-vs-parent-1.diff on a crossover
//     tasks/<id>.md           the full training task statements
//     briefing.md             the rendered change history (--history)
//     feedback.md             the critic's complaint on an in-round retry (--feedback)
//     mutate.log              the live transcript a streaming mutator writes (--log)
// evidence/, history/, and tasks/ are ambient container content the loop assembles and passes as
// `opts.staged` — the briefing points the agent at these paths on demand; they are not bin flags.
//
//   <bin> mutate --out <container>/skill --history <container>/briefing.md --log <container>/mutate.log
//         [--model <id>] [--feedback <container>/feedback.md] [--ref <container>/refs/parent-N ...]
//   -> edits files in --out IN PLACE (pre-staged; the bin copies nothing), prints
//      {"summary": "...", "reasoning": "..."} on the last line. Optional extra fields: "objective" (the
//      round objective a branching attempt 1 sets) and "stopped" (why the agent was cut short).
// --feedback is the critic's complaint on an in-round retry: the skill dir is then the agent's OWN
// previous (broken) attempt and the agent fixes it in place rather than the round being abandoned.

import fs from "node:fs";
import path from "node:path";
import { changedFiles, treeDigest } from "./diff.js";

export const MUTATOR_BIN = process.env.SKILL_EVAL_MUTATOR_BIN || "claude";

// Per-mutate budget. timeoutMs is the INITIAL grace (before the agent's transcript first grows); once it
// starts streaming, heartbeatMs — a smaller idle timeout reset on every transcript write — takes over, so
// a mutator that keeps making progress runs as long as it needs while a SILENT one is killed heartbeatMs
// after its last output instead of burning the whole initial budget (watchdog.js). Both are overridable
// via env (SKILL_EVAL_MUTATE_TIMEOUT_MS / SKILL_EVAL_MUTATE_HEARTBEAT_MS) or the loop's CLI flags. A
// too-tight heartbeat shows up as `mutate timed out after Ns` REJECTs that waste a round — raise it then.
const DEFAULT_TIMEOUT_MS = Number(process.env.SKILL_EVAL_MUTATE_TIMEOUT_MS) || 600000;
const DEFAULT_HEARTBEAT_MS = Number(process.env.SKILL_EVAL_MUTATE_HEARTBEAT_MS) || 180000;

// Shared with meta-skill.js — both subcommands drive the same mutator binary.
export function binInvocation(extra) {
  if (/\.(mjs|cjs|js)$/i.test(MUTATOR_BIN)) return { cmd: process.execPath, args: [MUTATOR_BIN, ...extra] };
  return { cmd: MUTATOR_BIN, args: extra };
}

// The staged filename for one solve-phase transcript. Exported because it is a CONTRACT between the
// briefing (loop.js renders "../solve/<name>" pointers) and the staging here — both sides must derive
// the same name from the task id or the agent Reads a path that does not exist.
export function solveStageName(task) {
  return `task-${String(task).replace(/[^A-Za-z0-9._-]+/g, "_")}.jsonl`;
}

// A solve transcript as the mutator may see it: the raw stream minus its `system` events. The init event
// names the operator's checkout, tools and plugins, and none of them say how the task was solved.
export function scrubTranscript(jsonl) {
  return jsonl.split(/\r?\n/).filter((line) => {
    if (!line.includes('"system"')) return true;
    try { return JSON.parse(line).type !== "system"; } catch { return true; }
  }).join("\n");
}

function* walkFiles(root) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) yield* walkFiles(full);
    else if (e.isFile()) yield full;
  }
}

// Write-protect a staged file or tree (0o444 sets FILE_ATTRIBUTE_READONLY on Windows). This is the
// weak-mutator guardrail: a misdirected Edit fails with a tool error the agent can course-correct on,
// instead of silently landing on a scratch copy and wasting the round.
function markReadOnly(p) {
  let st;
  try { st = fs.statSync(p); } catch { return; }
  if (st.isFile()) { try { fs.chmodSync(p, 0o444); } catch {} return; }
  for (const f of walkFiles(p)) { try { fs.chmodSync(f, 0o444); } catch {} }
}

// rm -rf that survives the read-only marks a PREVIOUS staging left behind: Node's rimraf usually
// clears Windows' read-only attribute on EPERM itself, but a failure here would abort the round, so
// fall back to explicitly re-opening the tree for writes and retrying once.
function rmStaged(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); return; } catch {}
  for (const f of walkFiles(p)) { try { fs.chmodSync(f, 0o666); } catch {} }
  fs.rmSync(p, { recursive: true, force: true });
}

export async function mutate(baseSkillDir, containerDir, { historyFile = null, model = null, timeoutMs = DEFAULT_TIMEOUT_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS, launcher, feedback = null, refs = [], solveTranscripts = [], staged = [] } = {}) {
  if (!launcher) throw new Error("mutate(): opts.launcher is required");

  // ---- Stage the container (host-side, BEFORE the agent spawns — under a sandbox the agent's box
  // holds only what this block put there).
  rmStaged(containerDir);
  const skillDir = path.join(containerDir, "skill");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.cpSync(baseSkillDir, skillDir, { recursive: true });

  // The live transcript (a sibling of skill/, so it is never swept into the committed genome). Passed
  // as --log so a streaming mutator (claude-mutator) writes it LIVE — the key win is a timeout: the
  // launcher force-kills the agent, so its buffered output never reaches us here, but the live-streamed
  // file already holds claude's partial transcript. Also the watchdog's heartbeat file.
  const logPath = path.join(containerDir, "mutate.log");
  const extra = ["mutate", "--out", skillDir, "--log", logPath];

  if (historyFile) {
    const briefingPath = path.join(containerDir, "briefing.md");
    try {
      fs.copyFileSync(historyFile, briefingPath);
      markReadOnly(briefingPath);
      extra.push("--history", briefingPath);
    } catch {}
  }
  if (model) extra.push("--model", model);

  // v4 merge seam: each ref is an ADDITIONAL parent genome to merge with the base. Staged as a
  // read-only COPY under refs/parent-N (numbering starts at 2 — the base in skill/ is parent 1), so
  // the immutable genome store is never named in the prompt, let alone writable. Repeatable —
  // population's crossover children pass one, an N-parent strategy may pass many; greedy/branching
  // pass none.
  const stagedRefs = [];
  for (const [i, r] of refs.filter(Boolean).entries()) {
    const dst = path.join(containerDir, "refs", `parent-${i + 2}`);
    try {
      fs.cpSync(r, dst, { recursive: true });
      stagedRefs.push(dst);
    } catch {}
  }
  if (stagedRefs.length) {
    markReadOnly(path.join(containerDir, "refs"));
    for (const d of stagedRefs) extra.push("--ref", d);
  }

  // Solve-phase demonstrations: the briefing lists "../solve/<name>" pointers (renderForAgent uses
  // solveStageName for the same names); stage a read-only copy of each transcript to match. The
  // data/solve originals stay retained for the dashboard but are never exposed to the agent.
  const solveDir = path.join(containerDir, "solve");
  let stagedSolve = 0;
  for (const s of solveTranscripts) {
    if (!s?.transcript_path) continue;
    try {
      fs.mkdirSync(solveDir, { recursive: true });
      fs.writeFileSync(path.join(solveDir, solveStageName(s.task)), scrubTranscript(fs.readFileSync(s.transcript_path, "utf-8")));
      stagedSolve++;
    } catch {}
  }
  if (stagedSolve) markReadOnly(solveDir);

  // Ambient container material the loop assembles ({rel, content} specs — evidence/, history/,
  // tasks/): the briefing points the agent at these paths on demand. Staged read-only like refs/solve.
  // A spec whose rel is absolute, escapes with "..", or targets the skill/ tree is dropped silently —
  // staged evidence must never be able to land in the committed genome.
  const stagedRoots = new Set();
  for (const s of staged) {
    const rel = s?.rel;
    if (typeof rel !== "string" || !rel) continue;
    if (path.isAbsolute(rel)) continue;
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.includes("..") || parts[0] === "skill") continue;
    const dst = path.join(containerDir, ...parts);
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, String(s.content ?? ""));
      stagedRoots.add(parts[0]);
    } catch {}
  }
  for (const root of stagedRoots) markReadOnly(path.join(containerDir, root));

  // Critic feedback for an in-round RETRY: the loop re-invokes mutate on the agent's own previous
  // (broken) output with this complaint; absent on the first try.
  if (feedback) {
    const fbPath = path.join(containerDir, "feedback.md");
    try {
      fs.writeFileSync(fbPath, String(feedback));
      markReadOnly(fbPath);
      extra.push("--feedback", fbPath);
    } catch {}
  }

  const { cmd, args } = binInvocation(extra);

  // cwd = the container: under sandbox "none" it merely sets the wrapper's cwd; under omnigent it is
  // THE bind — the box contains the container and nothing else. heartbeatFile = the live transcript:
  // while it keeps growing the agent is making progress, so the launcher resets the (smaller)
  // heartbeat; once it goes silent past heartbeatMs the launcher kills it — instead of waiting out
  // the full initial timeoutMs on a stalled agent.
  const result = await launcher.run(cmd, args, { cwd: containerDir, timeoutMs, heartbeatMs, heartbeatFile: logPath });
  const { code, stdout, stderr, timedOut } = result;

  // Fallback transcript: only write it if the mutator did NOT stream one (a non-streaming bin like the
  // fake, or a launcher that captured the output). A streamed log is richer — and on a timeout it's the
  // ONLY record — so never overwrite it with this end-of-run, launcher-view snapshot.
  let streamed = false;
  try { streamed = fs.statSync(logPath).size > 0; } catch {}
  if (!streamed) {
    try {
      fs.writeFileSync(
        logPath,
        `# exit=${code} timedOut=${!!timedOut} at ${new Date().toISOString()}\n\n=== STDOUT ===\n${stdout || ""}\n\n=== STDERR ===\n${stderr || ""}\n`
      );
    } catch {
      /* best-effort log; never let logging break the round */
    }
  }

  const hasSkill = fs.existsSync(path.join(skillDir, "SKILL.md"));
  const ok = code === 0 && hasSkill;
  let record = {};
  try { record = JSON.parse((stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "{}") ?? {}; } catch { /* no structured record */ }
  const field = (k) => (typeof record[k] === "string" && record[k].trim() ? record[k] : null);
  let summary = field("summary");
  // A change with no description still has to mean something in the ledger, which is all later rounds see.
  if (ok && !summary) {
    const files = changedFiles(treeDigest(baseSkillDir), treeDigest(skillDir));
    summary = `(no summary${field("stopped") ? `; ${field("stopped")}` : ""}; ${files.length ? `files changed: ${files.slice(0, 8).join(", ")}${files.length > 8 ? `, +${files.length - 8} more` : ""}` : "nothing changed"})`;
  }

  // A real, attributable reason (was a bare "mutate exited 1:" — see the rounds-4/5 mystery). Distinguish
  // a timeout (the launcher's timedOut flag — the agent was killed, so its own stderr never arrives) from
  // a non-zero exit (relay the agent's stderr tail) from an exit-0 that produced no skill.
  let reason = null;
  if (!ok) {
    const detail = (stderr || "").trim().slice(-500);
    if (timedOut) reason = `mutate timed out (killed): no transcript progress within the ${Math.round(heartbeatMs / 1000)}s heartbeat (initial budget ${Math.round(timeoutMs / 1000)}s)${detail ? `: ${detail}` : ""}`;
    else if (code !== 0) reason = `mutate exited ${code}${detail ? `: ${detail}` : ""}`;
    else reason = `mutate exited 0 but wrote no SKILL.md${detail ? `: ${detail}` : ""}`;
    reason += ` [see ${path.basename(containerDir)}/mutate.log]`;
  }
  return { ok, dir: skillDir, summary, reasoning: field("reasoning"), objective: field("objective"), reason };
}
