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
// scored) plus the change history briefing (objective + current scores + every prior kept/rejected
// attempt with its per-metric deltas), and asks for ONE focused change made by editing the files in
// place, ending with a {summary, reasoning} JSON line we relay back to the loop.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLAUDE = process.env.SKILL_EVAL_REAL_CLAUDE_BIN || "claude";
const MAX_TURNS = process.env.SKILL_EVAL_MUTATOR_MAX_TURNS || "100";

// Run CLAUDE directly when it's a real executable (the default `claude` on PATH); node-wrap it when it's
// a script file (.mjs/.cjs/.js) so a stand-in can be pointed at it via SKILL_EVAL_REAL_CLAUDE_BIN.
function claudeInvocation(extra) {
  if (/\.(mjs|cjs|js)$/i.test(CLAUDE)) return { cmd: process.execPath, args: [CLAUDE, ...extra] };
  return { cmd: CLAUDE, args: extra };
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
  const trunc = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; };
  const emit = (obj) => {
    // Capture the final text for the {summary,reasoning} contract.
    if (obj.type === "result" && typeof obj.result === "string") resultText = obj.result;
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
    finalText() { return resultText ?? lastAssistantText ?? ""; },
  };
}

// Extract the {summary, reasoning} result object from the agent's final text. The old trailing-regex
// (`/\{[\s\S]*\}\s*$/`) missed two real cases: the model wrapping the JSON in a ```json fence (the
// closing ``` broke the $-anchor — observed 2026-07-09, run d4434febbc901d61 round 2 lost its summary),
// and pretty-printed JSON (mutate.js parses the LAST stdout line, so a multi-line emission broke there
// instead). Scan backward from the last "{" until a slice parses, then RE-SERIALIZE — the output is
// always one line of valid JSON, whatever shape the model produced. null when nothing parses.
export function extractResultJson(text) {
  let t = String(text ?? "").trim();
  t = t.replace(/```+\s*$/, "").trimEnd(); // a trailing closing code fence hides the JSON — drop it
  for (let i = t.lastIndexOf("{"); i >= 0; i = t.lastIndexOf("{", i - 1)) {
    try {
      const o = JSON.parse(t.slice(i));
      if (o && typeof o === "object" && !Array.isArray(o)) return JSON.stringify(o);
    } catch { /* not a valid object from here — step back to the previous "{" */ }
  }
  return null;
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
  const tail =
    "\n\nAfter making your change, output ONLY a single JSON object on the last line describing your change: " +
    '{"summary": "<one line: what you changed>", "reasoning": "<why you expect the composite score to rise with this change>"}';
  return fix
    ? "You are FIXING your previous edit to a skill in your current working directory — the files here ARE that " +
      "previous attempt, and it has a problem that MUST be fixed:\n\n" + fix + "\n\nFix it directly in this " +
      "directory (editing or creating files as needed), KEEPING your intended improvement, then stop — do NOT " +
      "try to run, test, or evaluate the skill; a separate harness scores it. Never create a top-level file or " +
      "directory named eval, skill-building, .git, or node_modules — those names are reserved by the harness " +
      "and are SILENTLY DROPPED from the committed skill." + guideBlock + "\n\n" + briefing + tail
    : "You are improving a skill in your current working directory. " +
      "The skill is a FOLDER of files with SKILL.md as its entry point — you may EDIT existing files, CREATE " +
      "new files and subdirectories, and DELETE files; multi-file skills are welcome. Hard rules: " +
      "(1) SKILL.md must still exist when you finish; " +
      "(2) every file must be reachable from SKILL.md via a chain of references (`./skill/<path>` mentions or " +
      "markdown links — chains through other .md files are fine); " +
      "(3) never leave a pointer to a file that does not exist; " +
      "(4) never create a top-level file or directory named eval, skill-building, .git, or node_modules — " +
      "those names are reserved by the harness and are SILENTLY DROPPED from the committed skill. " +
      "Do NOT try to run, test, or evaluate the skill; a separate harness scores it." + crossover + guideBlock + "\n\n" + briefing + tail;
}

function mutate({ out: outDir, history, model, feedback, log, ref }) {
  const refs = ref == null ? [] : [].concat(ref);
  // --out arrives PRE-STAGED by the loop (scripts/mutate.js copies the base parent in host-side —
  // under a sandbox this process cannot reach the genome store to copy from, so it must not try).
  if (!outDir || !fs.existsSync(outDir)) {
    process.stdout.write(JSON.stringify({ summary: null, reasoning: null }) + "\n");
    process.stderr.write(`claude-mutator: --out dir missing or not staged: ${outDir}\n`);
    process.exit(1);
  }

  let briefing = "";
  try {
    briefing = fs.readFileSync(history, "utf-8");
  } catch {}
  // --feedback (set on an in-round retry): the skill dir is this agent's OWN previous attempt, which
  // failed the reference critic. Continue from it — fix the problem in place — rather than starting a
  // fresh change.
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

  // Live transcript: stream claude's stdout/stderr to the log AS IT ARRIVES (synchronous writes), so even
  // a round the launcher force-kills on the mutate timeout leaves a partial transcript on disk. The old
  // spawnSync buffered everything until claude exited, so a killed round logged NOTHING — i.e. the single
  // most useful case (a timeout) went blind. The path comes from the loop (mutate.js) via --log (env kept
  // as a fallback for older callers); it is a SIBLING of outDir, never inside it, so it's not swept into
  // the committed genome.
  const logPath = log || process.env.SKILL_EVAL_MUTATE_LOG || null;
  let logFd = null;
  if (logPath) {
    try { logFd = fs.openSync(logPath, "w"); fs.writeSync(logFd, `# live claude transcript at ${new Date().toISOString()}\n# cwd=${outDir}\n\n`); }
    catch { logFd = null; }
  }
  const tee = (s) => { if (logFd != null) { try { fs.writeSync(logFd, s); } catch {} } };
  const closeLog = () => { if (logFd != null) { try { fs.closeSync(logFd); } catch {} logFd = null; } };

  // The prompt goes via stdin, NOT as a `-p <prompt>` argv element: Windows CreateProcess caps the
  // command line at ~32K chars, and the briefing alone can exceed that (a grown briefing made every
  // spawn fail ENAMETOOLONG before claude even started). `claude -p` with no positional prompt reads
  // the prompt from stdin.
  // --output-format stream-json --verbose: claude emits line-delimited events AS IT WORKS. The default -p
  // (text) format buffered its whole output to the very end, so the live transcript stayed empty and the
  // mutate watchdog — which extends its deadline only when the log GROWS — killed any mutation slower than
  // the initial budget with nothing on disk. Streaming makes the heartbeat real and leaves a partial
  // transcript on a kill. The eval side already runs claude this way (scripts/eval/supervisor.js).
  const { cmd, args: cargs } = claudeInvocation(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : [])]);
  const child = spawn(cmd, cargs, { cwd: outDir, windowsHide: true });

  const sink = makeStreamSink(tee);
  let err = "";
  child.stdin.on("error", () => {}); // spawn failure surfaces via the 'error' handler below, not EPIPE here
  child.stdin.end(prompt);
  // Decode as UTF-8 STREAMS: a per-chunk d.toString() mangles any multi-byte character split across
  // two pipe reads (U+FFFD in the transcript, the lessons, and the {summary,reasoning} result).
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => sink.feed(d));
  child.stderr.on("data", (d) => { err += d; tee(`[stderr] ${d}`); });

  child.on("error", (e) => {
    // Spawn failure (e.g. the `claude` CLI not on PATH) — keep the JSON contract, surface why on stderr.
    process.stdout.write(JSON.stringify({ summary: null, reasoning: null }) + "\n");
    process.stderr.write(`claude-mutator: failed to spawn '${CLAUDE}': ${e.message}\n`);
    tee(`\n# spawn error: ${e.message}\n`);
    closeLog();
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    sink.flush();
    // The structured result line the loop parses — the trailing JSON of claude's FINAL assistant text
    // (its result event, or the last assistant message if we were killed before the result arrived).
    // extractResultJson tolerates code fences / pretty-printing and always emits ONE line of valid JSON.
    const finalText = sink.finalText();
    const json = extractResultJson(finalText);
    process.stdout.write((json ?? JSON.stringify({ summary: null, reasoning: null })) + "\n");

    // On failure, surface WHY on stderr — the loop relays our stderr into the attempt's note. Cover the
    // failure modes: killed by signal (the launcher's mutate-timeout) and a non-zero exit from claude
    // itself (relay claude's own stderr, falling back to a final-text tail).
    if (code !== 0) {
      const parts = [];
      if (signal) parts.push(`claude killed by signal ${signal} (likely the mutate timeout)`);
      const cstderr = err.trim();
      if (cstderr) parts.push(`claude stderr: ${cstderr.slice(-1500)}`);
      if (!cstderr && !signal) parts.push(`claude exited ${code} with no stderr; final-text tail: ${finalText.slice(-500) || "(empty)"}`);
      process.stderr.write("claude-mutator: " + parts.join(" | ") + "\n");
      tee(`\n# claude exited code=${code} signal=${signal || "none"}\n`);
    }
    closeLog();
    process.exit(code == null ? 1 : code);
  });
}

// Meta-skill update (pipeline §3): read the full attempt log and write cross-round LESSONS
// (which kinds of edits get kept/rejected on this suite) to --out. No file editing — claude's final
// response IS the lessons; we capture stdout and write it. Re-derived from the raw log each call
// (never shown the previous meta), so a wrong lesson can't persist through incremental edits.
function metaSkill({ history, out, model, log }) {
  let briefing = "";
  try { briefing = fs.readFileSync(history, "utf-8"); } catch {}
  const prompt =
    "You are the OPTIMIZER-SIDE MEMORY of a skill-optimization loop. Below is the full log of edit " +
    "attempts against one skill, each KEPT or REJECTED by a measured score gate. Extract DURABLE LESSONS " +
    "about what works on this task suite: which edit patterns get KEPT, which get REJECTED, and which " +
    "failures persist across many attempts. Write 5-12 concise markdown bullets. Generalize across " +
    "attempts — patterns, not a restatement of individual rounds — and do not propose a specific next " +
    "edit. Do not use any tools. Respond with ONLY the bullet list.\n\n" + briefing;

  const logPath = log || null;
  let logFd = null;
  if (logPath) {
    try { logFd = fs.openSync(logPath, "w"); fs.writeSync(logFd, `# live claude meta-skill transcript at ${new Date().toISOString()}\n\n`); }
    catch { logFd = null; }
  }
  const tee = (s) => { if (logFd != null) { try { fs.writeSync(logFd, s); } catch {} } };
  const closeLog = () => { if (logFd != null) { try { fs.closeSync(logFd); } catch {} logFd = null; } };

  // Same stdin contract as mutate(): the meta-skill prompt embeds the FULL attempt log, which outgrows
  // Windows' ~32K command-line cap even sooner than the briefing.
  const { cmd, args: cargs } = claudeInvocation(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : [])]);
  const child = spawn(cmd, cargs, { cwd: path.dirname(path.resolve(out)), windowsHide: true });

  const sink = makeStreamSink(tee);
  let err = "";
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  // Decode as UTF-8 STREAMS: a per-chunk d.toString() mangles any multi-byte character split across
  // two pipe reads (U+FFFD in the transcript, the lessons, and the {summary,reasoning} result).
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => sink.feed(d));
  child.stderr.on("data", (d) => { err += d; tee(`[stderr] ${d}`); });

  child.on("error", (e) => {
    process.stderr.write(`claude-mutator: failed to spawn '${CLAUDE}': ${e.message}\n`);
    tee(`\n# spawn error: ${e.message}\n`);
    closeLog();
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    sink.flush();
    const lessons = sink.finalText().trim();
    if (code === 0 && lessons) {
      try { fs.writeFileSync(out, lessons + "\n"); } catch (e) {
        process.stderr.write(`claude-mutator: cannot write ${out}: ${e.message}\n`);
        closeLog();
        process.exit(1);
      }
    } else if (code !== 0) {
      const parts = [];
      if (signal) parts.push(`claude killed by signal ${signal} (likely the meta-skill timeout)`);
      if (err.trim()) parts.push(`claude stderr: ${err.trim().slice(-1500)}`);
      process.stderr.write("claude-mutator: " + (parts.join(" | ") || `claude exited ${code}`) + "\n");
      tee(`\n# claude exited code=${code} signal=${signal || "none"}\n`);
    }
    closeLog();
    process.exit(code == null ? 1 : code);
  });
}

// Only drive the CLI when executed directly — importing the module (e.g. from the stream-sink test) must
// not trigger a subcommand dispatch.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { sub, flags } = args();
  if (sub === "mutate") mutate(flags);
  else if (sub === "meta") metaSkill(flags);
  else {
    process.stderr.write(`claude-mutator: unknown subcommand ${sub}\n`);
    process.exit(2);
  }
}
