// The mutation step: a SINGLE agent makes one focused change. It reads the incumbent skill and the
// rendered change history (so it learns from prior kept/rejected attempts), edits the skill into
// outDir, and reports a JSON {summary, reasoning} describing what it changed and why. Driven by the
// mutator binary behind SKILL_EVAL_MUTATOR_BIN (a deterministic fake for tests, or claude-mutator.mjs
// which drives `claude -p` for real).
//
//   <bin> mutate --in <incumbent> --out <candidate> --history <briefing.md> [--model <id>]
//         [--feedback <file>] [--log <file>] [--ref <dir> ...]
//   -> edits files in <candidate>, prints {"summary": "...", "reasoning": "..."} on the last line
// --feedback is the critic's complaint on an in-round retry: <in> is then the agent's OWN previous (broken)
// attempt and the agent fixes it in place rather than the round being abandoned.
// --log is where a streaming mutator (claude-mutator) writes its live transcript (see below).
//
// v2: the spawn is routed through the sandbox launcher (design §7) — the mutator agent is isolated by
// policy (contamination control + containment), so what "run this command" means follows config.sandbox.

import fs from "node:fs";
import path from "node:path";

export const MUTATOR_BIN = process.env.SKILL_EVAL_MUTATOR_BIN || "claude";

// Per-mutate budget. timeoutMs is the INITIAL grace (before the agent's transcript first grows); once it
// starts streaming, heartbeatMs — a smaller idle timeout reset on every transcript write — takes over, so
// a mutator that keeps making progress runs as long as it needs while a SILENT one is killed heartbeatMs
// after its last output instead of burning the whole initial budget (watchdog.js). Both are overridable
// via env (SKILL_EVAL_MUTATE_TIMEOUT_MS / SKILL_EVAL_MUTATE_HEARTBEAT_MS) or the loop's CLI flags. A
// too-tight heartbeat shows up as `mutate timed out after Ns` REJECTs that waste a round — raise it then.
const DEFAULT_TIMEOUT_MS = Number(process.env.SKILL_EVAL_MUTATE_TIMEOUT_MS) || 600000;
const DEFAULT_HEARTBEAT_MS = Number(process.env.SKILL_EVAL_MUTATE_HEARTBEAT_MS) || 180000;

// Shared with distill.js — both subcommands drive the same mutator binary.
export function binInvocation(extra) {
  if (/\.(mjs|cjs|js)$/i.test(MUTATOR_BIN)) return { cmd: process.execPath, args: [MUTATOR_BIN, ...extra] };
  return { cmd: MUTATOR_BIN, args: extra };
}

export async function mutate(incumbentDir, outDir, { historyFile = null, model = null, timeoutMs = DEFAULT_TIMEOUT_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS, launcher, feedback = null, refs = [] } = {}) {
  if (!launcher) throw new Error("mutate(): opts.launcher is required");
  fs.rmSync(outDir, { recursive: true, force: true });
  // The transcript path (a SIBLING of outDir, so the rmSync above never clobbers it and it's not swept
  // into the committed genome). Passed as --log so a streaming agent (claude-mutator) can write it LIVE —
  // the key win is a timeout: the launcher force-kills the agent, so its buffered output never reaches us
  // here, but the live-streamed file already holds claude's partial transcript. (An argument, not env —
  // process-global env mutation was a footgun for any future parallel mutate.)
  const logPath = `${outDir}.mutate.log`;
  const extra = ["mutate", "--in", incumbentDir, "--out", outDir, "--log", logPath];
  if (historyFile) extra.push("--history", historyFile);
  if (model) extra.push("--model", model);
  // v4 merge seam: each --ref hands the mutator an ADDITIONAL read-only parent genome dir to merge
  // with the base (the working directory, --in). Repeatable — crossover passes one, a future N-parent
  // strategy passes many. Ignored by greedy/branching (they pass none).
  for (const r of refs) if (r) extra.push("--ref", r);
  // Critic feedback for an in-round RETRY: the loop re-invokes mutate on the agent's own previous (broken)
  // output with this complaint. Write it to a SIBLING file (never inside outDir, so it survives the rmSync
  // above and isn't swept into the committed genome) and point the agent at it; absent on the first try.
  const fbPath = feedback ? `${outDir}.feedback.md` : null;
  if (fbPath) {
    try { fs.writeFileSync(fbPath, String(feedback)); extra.push("--feedback", fbPath); } catch {}
  }
  const { cmd, args } = binInvocation(extra);

  // heartbeatFile = the live transcript claude-mutator streams to: while it keeps growing the agent is
  // making progress, so the launcher resets the (smaller) heartbeat; once it goes silent past heartbeatMs
  // the launcher kills it — instead of waiting out the full initial timeoutMs on a stalled agent.
  let result;
  try {
    result = await launcher.run(cmd, args, { timeoutMs, heartbeatMs, heartbeatFile: logPath });
  } finally {
    // The feedback file is transient (its text is already in the console log + the attempt note).
    if (fbPath) { try { fs.rmSync(fbPath, { force: true }); } catch {} }
  }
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

  const hasSkill = fs.existsSync(path.join(outDir, "SKILL.md"));
  const ok = code === 0 && hasSkill;
  let summary = null;
  let reasoning = null;
  try {
    const j = JSON.parse((stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "{}");
    summary = typeof j.summary === "string" ? j.summary : null;
    reasoning = typeof j.reasoning === "string" ? j.reasoning : null;
  } catch {
    /* no structured record — the loop still has the genome diff */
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
    reason += ` [see ${path.basename(outDir)}.mutate.log]`;
  }
  return { ok, dir: outDir, summary, reasoning, reason };
}
