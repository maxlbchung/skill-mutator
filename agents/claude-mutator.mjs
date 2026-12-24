#!/usr/bin/env node
// The REAL mutator agent: drives `claude -p` to implement the single-change contract
//   mutate --out <container>/skill --history <briefing.md> [--model <id>] [--feedback <file>] [--log <file>] [--ref <dir> ...]
// Point SKILL_EVAL_MUTATOR_BIN at this for a real run; the dry run uses fakes/fake-mutator.mjs.
//
// The loop (scripts/mutate.js) stages a per-mutate CONTAINER host-side before this bin spawns: the
// incumbent skill is already copied into --out, and every path this bin receives (--history,
// --feedback, --log, --ref) lives inside the same container — this process copies nothing and never
// needs to read outside it (that is what makes the mutator sandboxable: one bind covers everything).
// It shows claude the skill-authoring guide (a fixed reference on how skills are delivered and
// scored) plus the briefing (objective, current scores, per-task evidence, recent attempts), and asks
// for ONE focused change made by editing the files in place, ending with a {summary, reasoning} JSON
// line we relay back to the loop. The claude it spawns is confined to the container (mutateArgs).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentEnv, isolationArgs } from "../scripts/agent-env.js";
import { changedFiles, treeDigest } from "../scripts/diff.js";

const CLAUDE = process.env.SKILL_EVAL_REAL_CLAUDE_BIN || "claude";
const MAX_TURNS = process.env.SKILL_EVAL_MUTATOR_MAX_TURNS || "100";

// What the mutator's claude may touch. "container" (default): read this mutate's container (the skill dir
// and its siblings), write only the skill dir, no shell beyond read-only commands and rm/mv/mkdir. Anything
// else is refused without a prompt. Without this the agent can open the validation and test suites, the DB
// and other runs' cells, which would leak the held-out tasks into the skill.
// SKILL_EVAL_MUTATOR_PERMISSIONS=bypass restores the old --dangerously-skip-permissions behaviour, for a
// CLI version or platform where these rules wrongly refuse edits to the skill itself. It is part of the
// mutator fingerprint (scripts/identity.js), so the two modes never share a run.
export const PERMISSIONS_ENV = "SKILL_EVAL_MUTATOR_PERMISSIONS";
const TOOLS = "Read,Edit,Write,Glob,Grep,Bash";
const ALLOWED = ["Edit(./**)", "Write(./**)", "Bash(rm *)", "Bash(mv *)", "Bash(mkdir *)"];

function permissionMode() {
  const mode = process.env[PERMISSIONS_ENV] || "container";
  if (mode !== "container" && mode !== "bypass") throw new Error(`${PERMISSIONS_ENV} must be "container" or "bypass" (got "${mode}")`);
  return mode;
}

const commonArgs = (model) => ["-p", "--output-format", "stream-json", "--verbose", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : []), ...isolationArgs(), "--disable-slash-commands"];

// `--add-dir ..` is what makes the container's siblings (../evidence, ../tasks, …) readable; the write rules
// are relative to the cwd (the skill dir).
export function mutateArgs(model = null) {
  return [...commonArgs(model), ...(permissionMode() === "bypass"
    ? ["--dangerously-skip-permissions"]
    : ["--permission-mode", "dontAsk", "--add-dir", "..", "--tools", TOOLS, "--allowedTools", ...ALLOWED])];
}

// The lessons step only reads its prompt and answers, so it gets no tools at all.
export const metaArgs = (model = null) => [...commonArgs(model), "--tools", ""];

// Refused edits INSIDE the skill dir. The rules allow every one of those, so a refusal means the permission
// setup does not work here, not that the agent overreached. Dot-directories are the CLI's own protected
// paths (.git, .claude, …) and stay refused in every mode.
export function deniedSkillEdits(denials, outDir) {
  const roots = [path.resolve(outDir)];
  try { roots.push(fs.realpathSync(outDir)); } catch {} // the CLI reports resolved paths (macOS /tmp, 8.3 names)
  return (denials ?? []).filter((d) => {
    const f = /^(Edit|Write)$/.test(d?.tool_name) && d.tool_input?.file_path;
    return !!f && roots.some((root) => {
      const rel = path.relative(root, path.resolve(root, f));
      return rel && !path.isAbsolute(rel) && !rel.split(path.sep).some((seg) => seg.startsWith("."));
    });
  });
}

// Run CLAUDE directly when it's a real executable (the default `claude` on PATH); node-wrap it when it's
// a script file (.mjs/.cjs/.js) so a stand-in can be pointed at it via SKILL_EVAL_REAL_CLAUDE_BIN.
function claudeInvocation(extra) {
  const standIn = /\.(mjs|cjs|js)$/i.test(CLAUDE);
  const env = agentEnv({ standIn }); // never log it: it carries the operator's credentials
  return standIn ? { cmd: process.execPath, args: [CLAUDE, ...extra], env } : { cmd: CLAUDE, args: extra, env };
}

function args() {
  const a = process.argv.slice(2);
  const flags = {};
  // A repeated flag (--ref <dir> --ref <dir>) accumulates into an array; single flags stay scalar.
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith("--")) continue;
    const k = a[i].slice(2);
    const v = a[++i];
    if (k in flags) flags[k] = [].concat(flags[k], v);
    else flags[k] = v;
  }
  return { sub: a[0], flags };
}

// Consume a `claude -p --output-format stream-json --verbose` event stream. Feed it raw stdout chunks
// (which may split mid-line); it tees a READABLE transcript to the log as events arrive — so the mutate
// watchdog sees steady growth (it extends its deadline only when the log GROWS) and a killed round leaves
// a PARTIAL transcript instead of nothing — while capturing the final assistant text for the
// {summary,reasoning} contract. Robust to chunk boundaries, CRLF, BOM, and non-JSON noise. Event shapes
// verified against this repo's eval stream.jsonl: line-delimited {type:"assistant"|"user"|"system"|
// "result",…}; `system/thinking_tokens` fire per generated token (frequent), so they double as a
// keep-alive — throttled here to one progress line every few seconds so they feed the watchdog without
// flooding the transcript. The default (text) output-format buffered everything to the end, so the live
// transcript stayed empty and any mutation slower than the initial budget was killed blind.
export function makeStreamSink(tee) {
  let buf = "";
  let resultText = null;      // {type:"result"}.result — the authoritative final text
  let lastAssistantText = ""; // fallback if we're killed before the result event arrives
  let lastThinkAt = 0;
  let last = null;            // the result event itself: how the session ended, and what it was refused
  const trunc = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; };
  const emit = (obj) => {
    // Capture the final text for the {summary,reasoning} contract.
    if (obj.type === "result") {
      last = { subtype: obj.subtype ?? null, denials: Array.isArray(obj.permission_denials) ? obj.permission_denials : [] };
      if (typeof obj.result === "string") resultText = obj.result;
    }
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const t = obj.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      if (t.trim()) lastAssistantText = t;
    }
    // Render a readable transcript line ("" = skip). tee() growth is what keeps the watchdog alive.
    let line = "";
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const parts = [];
      for (const b of obj.message.content) {
        if (b.type === "thinking" && b.thinking) parts.push(`[thinking] ${trunc(b.thinking, 2000)}`);
        else if (b.type === "text" && b.text) parts.push(b.text);
        else if (b.type === "tool_use") parts.push(`→ ${b.name} ${trunc(JSON.stringify(b.input ?? {}), 300)}`);
      }
      line = parts.join("\n");
    } else if (obj.type === "user" && Array.isArray(obj.message?.content)) {
      const parts = [];
      for (const b of obj.message.content) {
        if (b.type === "tool_result") {
          const c = typeof b.content === "string" ? b.content
            : Array.isArray(b.content) ? b.content.map((x) => x.text ?? "").join("") : "";
          parts.push(`⤷ ${trunc(c, 500)}`);
        }
      }
      line = parts.join("\n");
    } else if (obj.type === "result") {
      line = `\n[done: ${obj.subtype ?? (obj.is_error ? "error" : "success")}${obj.is_error ? " ERROR" : ""} · ${Math.round((obj.duration_ms ?? 0) / 1000)}s · ${obj.num_turns ?? "?"} turns]`;
    } else if (obj.type === "system" && obj.subtype === "init") {
      line = `[session ${obj.model ?? ""}]`;
    } else if (obj.type === "system" && obj.subtype === "thinking_tokens") {
      const now = Date.now(); // per-token keep-alive — throttle so it feeds the watchdog, not floods the log
      if (now - lastThinkAt > 3000) { lastThinkAt = now; line = `[thinking… ~${obj.estimated_tokens ?? "?"}t]`; }
    }
    if (line) tee(line + "\n");
  };
  const handle = (raw) => {
    const s = raw.replace(/\r$/, "").replace(/^﻿/, "").trim();
    if (!s) return;
    let obj;
    try { obj = JSON.parse(s); } catch { return; } // ignore non-JSON noise
    try { emit(obj); } catch { /* never let a malformed event break the round */ }
  };
  return {
    feed(chunk) { buf += chunk; let nl; while ((nl = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, nl)); buf = buf.slice(nl + 1); } },
    flush() { if (buf) { handle(buf); buf = ""; } },
    // A result can be empty (the session ended on a tool call); the last thing the agent said still counts.
    finalText() { return resultText?.trim() ? resultText : lastAssistantText; },
    ended() { return last; },
  };
}

// Extract the {summary, reasoning} result object from the agent's final text, whatever surrounds it: a
// ```json fence, pretty-printing, a sentence after it, braces in the prose. The LAST object with a string
// `summary` wins (else the last object); it is re-serialized because mutate.js reads one stdout line.
// When nothing parses (a raw newline or an unescaped quote inside a string, or a reply cut off mid-object),
// the two fields are lifted out by pattern — losing the summary costs every later round its memory of this
// change. null when there is nothing to find.
const RESULT_TAIL_CHARS = 40000; // the object is at the end; also bounds the scan below
export function extractResultJson(text) {
  const t = String(text ?? "").slice(-RESULT_TAIL_CHARS);
  let any = null;
  let best = null;
  for (let i = t.indexOf("{"); i >= 0;) {
    const end = closingBrace(t, i);
    let o = null;
    if (end > 0) { try { o = JSON.parse(t.slice(i, end + 1)); } catch { /* prose braces, not JSON */ } }
    if (o) {
      any = o;
      if (typeof o.summary === "string") best = o;
    }
    i = t.indexOf("{", o ? end + 1 : i + 1);
  }
  if (best) return JSON.stringify(best);
  const summary = looseField(t, "summary");
  if (summary) return JSON.stringify({ summary, reasoning: looseField(t, "reasoning") });
  return any ? JSON.stringify(any) : null;
}

// Index of the "}" matching the "{" at `start`, ignoring braces inside strings; -1 when unbalanced.
function closingBrace(t, start) {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

// The last `"name": "…"` in broken JSON. The value ends at a quote followed by the next known key, the
// closing brace, or the end of the text; an unterminated value runs to the end.
function looseField(t, name) {
  const at = [...t.matchAll(new RegExp(`"${name}"\\s*:\\s*"`, "g"))].pop();
  if (!at) return null;
  const rest = t.slice(at.index + at[0].length);
  const end = /"\s*(?:,\s*"(?:summary|reasoning|objective)"\s*:|\}|$)/.exec(rest);
  const value = (end ? rest.slice(0, end.index) : rest).replace(/\\n|\\t/g, " ").replace(/\\(["\\/])/g, "$1").replace(/\s+/g, " ").trim();
  return value || null;
}

// The FIXED skill-authoring guide handed to every mutate (never to the meta-skill update): a never-mutated
// reference on how the harness delivers and scores skills — the cost formula (cache vs output
// tokens), when to ship scripts, when references/examples/templates pay, and the critic's
// structural rules. It lives beside this agent (agents/skill-authoring/), NOT with the mutated
// skills, so it can never leak into a genome; only its body text travels, embedded in the prompt —
// the same embed-verbatim pattern the eval harness uses for SKILL.md itself. Override the path via
// SKILL_EVAL_AUTHORING_SKILL; a missing/unreadable file just omits the section (never fails a round).
const AUTHORING_SKILL =
  process.env.SKILL_EVAL_AUTHORING_SKILL ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "skill-authoring", "SKILL.md");

export function loadAuthoringGuide(p = AUTHORING_SKILL) {
  let text;
  try { text = fs.readFileSync(p, "utf-8"); } catch { return ""; }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text); // body only — frontmatter is loader metadata
  return (fm ? text.slice(fm[0].length) : text).trim();
}

// Stage the guide's DETAIL files (every sibling of its SKILL.md) read-only into the container at
// <container>/guide/, so the embedded core's `../guide/<file>` pointers resolve from the agent's
// cwd (the skill dir) — the same relative convention refs/ and solve/ use. Staged here, not in
// scripts/mutate.js: the guide is agent-side by design, and this process can read the guide dir
// whenever it can read the guide at all. Failure is NON-FATAL — the core still embeds, its
// pointers just dangle, and the round proceeds (same degradation as a missing guide).
export function stageGuideFiles(outDir, guidePath = AUTHORING_SKILL) {
  try {
    const src = path.dirname(guidePath);
    const entries = fs.readdirSync(src, { withFileTypes: true }).filter((e) => e.name !== "SKILL.md");
    if (!entries.length) return false;
    const dest = path.join(path.dirname(path.resolve(outDir)), "guide");
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    for (const e of entries) fs.cpSync(path.join(src, e.name), path.join(dest, e.name), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

// Where the agent may look and what it can run. The tool rules enforce this (mutateArgs); saying it saves
// the turns a refusal would cost.
const SCOPE =
  " Everything you may use is in this directory and its siblings (../evidence, ../history, ../tasks, ../guide, " +
  "../solve, ../refs; some may be absent). Do not look elsewhere. Glob and Grep reach a sibling through their " +
  "path argument, not through a ../ pattern. Only this directory is writable, and the shell is limited to " +
  "read-only commands plus rm, mv and mkdir.";

// Assembles the full mutate prompt (exported for tests — what surrounds the briefing is contract,
// not formatting). `fix` non-empty switches to the in-round retry frame; `crossover` is the
// pre-rendered merge block ("" when there are no extra parents); `guide` is the skill-authoring
// guide body ("" omits the section, reproducing the pre-guide prompt).
export function buildMutatePrompt({ fix = "", briefing = "", crossover = "", guide = "" } = {}) {
  const guideBlock = guide
    ? "\n\nThe following FIXED skill-authoring guide describes exactly how the harness delivers and " +
      "scores skills — treat its mechanics as ground truth when choosing and shaping your change:\n\n" +
      guide + "\n\n---\n"
    : "";
  if (fix) {
    return "You are FIXING your previous edit to a skill in your current working directory — the files here ARE that " +
      "previous attempt, and it has a problem that MUST be fixed:\n\n" + fix + "\n\nFix it directly in this " +
      "directory (editing or creating files as needed), KEEPING your intended improvement and adding no other " +
      "change, then stop — do NOT try to run, test, or evaluate the skill; a separate harness scores it. Never " +
      "create a top-level file or directory named eval, skill-building, .git, or node_modules — those names are " +
      "reserved by the harness and are SILENTLY DROPPED from the committed skill." + SCOPE + guideBlock +
      "\n\nFor reference, the briefing your previous edit answered:\n\n" + briefing +
      "\n\nAfter the repair, output ONLY a single JSON object on the last line describing the REPAIR (your " +
      'original summary is already on record): {"summary": "<one line: what you repaired>", "reasoning": "<why the intended improvement is intact>"}';
  }
  return "You are improving a skill in your current working directory. " +
    "The skill is a FOLDER of files with SKILL.md as its entry point — you may EDIT existing files, CREATE " +
    "new files and subdirectories, and DELETE files; multi-file skills are welcome. Hard rules: " +
    "(1) SKILL.md must still exist when you finish; " +
    "(2) every file must be reachable from SKILL.md via a chain of references (`./skill/<path>` mentions or " +
    "markdown links — chains through other .md files are fine); " +
    "(3) never leave a pointer to a file that does not exist; " +
    "(4) never create a top-level file or directory named eval, skill-building, .git, or node_modules — " +
    "those names are reserved by the harness and are SILENTLY DROPPED from the committed skill. " +
    "Do NOT try to run, test, or evaluate the skill; a separate harness scores it." + SCOPE + crossover + guideBlock + "\n\n" + briefing +
    "\n\nAfter making your change, output ONLY a single JSON object on the last line describing your change " +
    "(plus any extra field this round's instructions ask for): " +
    '{"summary": "<one line: what you changed>", "reasoning": "<why you expect the composite score to rise with this change>"}';
}

// Spawn claude with the prompt on stdin and stream it into a transcript. Resolves when it is gone:
// { code, signal, stderr, spawnError, sink }.
//
// Prompt via stdin, NOT as a `-p <prompt>` argv element: Windows CreateProcess caps the command line at
// ~32K chars, and the briefing alone can exceed that (a grown briefing made every spawn fail
// ENAMETOOLONG before claude even started). `claude -p` with no positional prompt reads it from stdin.
//
// Live transcript: stdout/stderr go to the log AS THEY ARRIVE (synchronous writes), so even a round the
// launcher force-kills on the mutate timeout leaves a partial transcript, and the watchdog, which extends
// its deadline only when the log GROWS, sees a working agent as alive. That needs stream-json: the default
// text format buffers everything to the end. The path comes from the loop (mutate.js) via --log; it is a
// SIBLING of the skill dir, never inside it, so it is not swept into the committed genome.
function runClaude({ cargs, cwd, prompt, logPath, title }) {
  let logFd = null;
  if (logPath) {
    try { logFd = fs.openSync(logPath, "w"); fs.writeSync(logFd, `# live claude ${title} at ${new Date().toISOString()}\n# cwd=${cwd}\n\n`); }
    catch { logFd = null; }
  }
  const tee = (s) => { if (logFd != null) { try { fs.writeSync(logFd, s); } catch {} } };
  const sink = makeStreamSink(tee);
  return new Promise((resolve) => {
    const { cmd, args: argv, env } = claudeInvocation(cargs);
    const child = spawn(cmd, argv, { cwd, env, windowsHide: true });
    let stderr = "";
    let settled = false;
    const settle = (r) => {
      if (settled) return;
      settled = true;
      sink.flush();
      if (r.spawnError) tee(`\n# spawn error: ${r.spawnError}\n`);
      else if (r.code !== 0) tee(`\n# claude exited code=${r.code} signal=${r.signal || "none"}\n`);
      if (logFd != null) { try { fs.closeSync(logFd); } catch {} logFd = null; }
      resolve({ stderr: stderr.trim(), sink, ...r });
    };
    child.stdin.on("error", () => {}); // spawn failure surfaces via the 'error' handler below, not EPIPE here
    child.stdin.end(prompt);
    child.stdout.on("data", (d) => sink.feed(d.toString()));
    child.stderr.on("data", (d) => { const s = d.toString(); stderr += s; tee(`[stderr] ${s}`); });
    child.on("error", (e) => settle({ code: 1, signal: null, spawnError: `failed to spawn '${CLAUDE}': ${e.message}` }));
    child.on("close", (code, signal) => settle({ code: code == null ? 1 : code, signal, spawnError: null }));
  });
}

// Why a session failed, for the attempt's note (the loop relays our stderr): a spawn failure, a kill by the
// launcher's timeout, or claude's own exit.
function failureText({ code, signal, stderr, spawnError, sink }) {
  if (spawnError) return spawnError;
  const parts = [];
  if (signal) parts.push(`claude killed by signal ${signal} (likely the launcher's timeout)`);
  if (stderr) parts.push(`claude stderr: ${stderr.slice(-1500)}`);
  if (!parts.length) parts.push(`claude exited ${code} with no stderr; final-text tail: ${sink.finalText().slice(-500) || "(empty)"}`);
  return parts.join(" | ");
}

async function mutate({ out: outDir, history, model, feedback, log, ref }) {
  const refs = ref == null ? [] : [].concat(ref);
  // --out arrives PRE-STAGED by the loop (scripts/mutate.js copies the base parent in host-side —
  // under a sandbox this process cannot reach the genome store to copy from, so it must not try).
  if (!outDir || !fs.existsSync(outDir)) {
    process.stdout.write(JSON.stringify({ summary: null, reasoning: null }) + "\n");
    process.stderr.write(`claude-mutator: --out dir missing or not staged: ${outDir}\n`);
    return 1;
  }

  let briefing = "";
  try {
    briefing = fs.readFileSync(history, "utf-8");
  } catch {}
  // --feedback (set on an in-round retry): the skill dir is this agent's OWN previous attempt, which
  // failed a check. Continue from it — repair it in place — rather than starting a fresh change.
  let fix = "";
  if (feedback) { try { fix = fs.readFileSync(feedback, "utf-8"); } catch {} }

  // v4 merge: each --ref points at an ADDITIONAL parent genome, staged by the loop as a read-only
  // copy beside the skill dir (../refs/parent-N). Surfaced in the prompt by RELATIVE path so the
  // agent never learns a location outside its container. Absent for greedy/branching; population's
  // crossover children pass one, N-parent strategies may pass many.
  let crossover = "";
  if (refs.length) {
    try {
      // Enumerate each ref's skill files so the prompt names them; the agent can Read any file inside
      // a ref directory (a read-only staged copy — the working directory is the base parent's copy,
      // and that IS what commits into the new genome).
      const walk = (dir, base = dir, acc = []) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full, base, acc);
          else if (e.isFile()) acc.push(path.relative(base, full).split(path.sep).join("/"));
        }
        return acc;
      };
      const disp = (dir) => path.relative(outDir, dir).split(path.sep).join("/") || ".";
      const listing = refs
        .map((dir, i) => `- parent ${i + 2} at ${disp(dir)}: ${walk(dir).slice(0, 40).join(", ")}`)
        .join("\n");
      const many = refs.length > 1;
      crossover =
        `\n\nMERGE (crossover): ${many ? `${refs.length} additional parent genomes are` : `a SECOND parent genome is`} staged READ-ONLY beside your ` +
        `working directory (paths relative to it) at:\n${listing}\n` +
        `Read any of those files to see each parent's design — they are read-only copies, writes to them ` +
        `fail, and they never ship. Your goal is to COMBINE the strengths of parent 1 (this working ` +
        `directory) and the other parent${many ? "s" : ""} here. Cherry-pick, merge ` +
        `sections, adopt one parent's naming while keeping another's rules — whatever you expect will beat ` +
        `every parent on the score.`;
    } catch { crossover = ""; }
  }

  stageGuideFiles(outDir); // ../guide/<file> pointers in the embedded core resolve inside the container
  const prompt = buildMutatePrompt({ fix, briefing, crossover, guide: loadAuthoringGuide() });

  const before = treeDigest(outDir);
  const run = await runClaude({ cargs: mutateArgs(model), cwd: outDir, prompt, logPath: log || process.env.SKILL_EVAL_MUTATE_LOG || null, title: "transcript" });
  const changed = changedFiles(before, treeDigest(outDir));
  const { subtype = null, denials = [] } = run.sink.ended() ?? {};

  const result = { summary: null, reasoning: null, ...JSON.parse(extractResultJson(run.sink.finalText()) ?? "{}") };
  let { code } = run;
  let problem = null;
  const refused = deniedSkillEdits(denials, outDir);
  if (refused.length || (!changed.length && denials.length)) {
    const shown = (refused.length ? refused : denials).map((d) => `${d.tool_name} ${d.tool_input?.file_path ?? d.tool_input?.command ?? ""}`.trim().slice(0, 100));
    code = code || 1;
    problem = `${refused.length ? "the CLI refused edits to the skill itself" : "no change, and the CLI refused tool calls"} (${shown.slice(0, 2).join("; ")}${shown.length > 2 ? `; +${shown.length - 2} more` : ""}). ` +
      `If the permission rules do not work on this machine, relaunch with ${PERMISSIONS_ENV}=bypass`;
  } else if (subtype === "error_max_turns" && changed.length && fs.existsSync(path.join(outDir, "SKILL.md"))) {
    // The CLI exits 1 at the turn limit, but the edits are on disk and paid for. Hand them over: the
    // structural critic and the evaluation judge them like any other change.
    code = 0;
    result.stopped = `stopped at the ${MAX_TURNS}-turn limit`;
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  if (code !== 0) process.stderr.write(`claude-mutator: ${problem ?? failureText(run)}\n`);
  return code;
}

// Meta-skill update (pipeline §3): read the full attempt log and write cross-round LESSONS
// (which kinds of edits get kept/rejected on this suite) to --out. No file editing — claude's final
// response IS the lessons; we capture stdout and write it. Re-derived from the raw log each call
// (never shown the previous meta), so a wrong lesson can't persist through incremental edits.
async function metaSkill({ history, out, model, log }) {
  let briefing = "";
  try { briefing = fs.readFileSync(history, "utf-8"); } catch {}
  const prompt =
    "You are the OPTIMIZER-SIDE MEMORY of a skill-optimization loop. Below is the scoring setup and the full log " +
    "of edit attempts against one skill, each measured and then kept or rejected. Extract DURABLE LESSONS about " +
    "what works on this task suite: which kinds of edit raised the score, which lowered it, which made no " +
    "measurable difference, and which training tasks stay lost whatever was tried. Write 5-12 concise markdown " +
    "bullets. Generalize across attempts — patterns, not a restatement of individual rounds — and do not propose " +
    "a specific next edit. Cite the rounds that support each lesson. Mark a lesson (tentative) if it rests on a " +
    "single attempt or on a difference within noise. Do not state a cause the log does not show. " +
    "Respond with ONLY the bullet list.\n\n" + briefing;

  const run = await runClaude({ cargs: metaArgs(model), cwd: path.dirname(path.resolve(out)), prompt, logPath: log || null, title: "meta-skill transcript" });
  if (run.code !== 0) {
    process.stderr.write(`claude-mutator: ${failureText(run)}\n`);
    return run.code;
  }
  const lessons = run.sink.finalText().trim();
  if (lessons) {
    try { fs.writeFileSync(out, lessons + "\n"); } catch (e) {
      process.stderr.write(`claude-mutator: cannot write ${out}: ${e.message}\n`);
      return 1;
    }
  }
  return 0;
}

// Only drive the CLI when executed directly — importing the module (e.g. from the stream-sink test) must
// not trigger a subcommand dispatch.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { sub, flags } = args();
  const run = { mutate, meta: metaSkill }[sub];
  if (!run) process.stderr.write(`claude-mutator: unknown subcommand ${sub}\n`);
  // exitCode, not exit(): stdout is a pipe on Windows, and exit() can cut the result line off.
  process.exitCode = run ? await run(flags).catch((e) => { process.stderr.write(`claude-mutator: ${e.message}\n`); return 1; }) : 2;
}
