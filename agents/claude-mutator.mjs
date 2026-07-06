#!/usr/bin/env node
// The REAL mutator agent: drives `claude -p` to implement the single-change contract
//   mutate --in <dir> --out <dir> --history <briefing.md> [--model <id>] [--feedback <file>] [--log <file>] [--ref <dir> ...]
// Point SKILL_EVAL_MUTATOR_BIN at this for a real run; the dry run uses fakes/fake-mutator.mjs.
//
// It copies the incumbent skill into <out>, shows claude the change history briefing (objective +
// current scores + every prior kept/rejected attempt with its per-metric deltas), and asks for ONE
// focused change made by editing the files in place, ending with a {summary, reasoning} JSON line we
// relay back to the loop.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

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

function mutate({ in: inDir, out: outDir, history, model, feedback, log, ref }) {
  const refs = ref == null ? [] : [].concat(ref);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(inDir, outDir, { recursive: true });

  let briefing = "";
  try {
    briefing = fs.readFileSync(history, "utf-8");
  } catch {}
  // --feedback (set on an in-round retry): <inDir> is this agent's OWN previous attempt, which failed the
  // reference critic. Continue from it — fix the problem in place — rather than starting a fresh change.
  let fix = "";
  if (feedback) { try { fix = fs.readFileSync(feedback, "utf-8"); } catch {} }

  // v4 merge: each --ref points at an ADDITIONAL parent genome directory (repeatable). The agent's
  // working directory holds the BASE parent (parent 1); every ref's file tree is surfaced in the
  // prompt so a merge can be reasoned about. Absent for greedy/branching; crossover passes one,
  // N-parent strategies may pass many.
  let crossover = "";
  if (refs.length) {
    try {
      // Enumerate each ref's skill files so the prompt names them; the agent can Read any file inside
      // a ref directory (a read-only reference tree — the working directory is the base parent's copy,
      // and that IS what commits into the new genome).
      const walk = (dir, base = dir, acc = []) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full, base, acc);
          else if (e.isFile()) acc.push(path.relative(base, full).split(path.sep).join("/"));
        }
        return acc;
      };
      const listing = refs
        .map((dir, i) => `- parent ${i + 2} at ${dir}: ${walk(dir).slice(0, 40).join(", ")}`)
        .join("\n");
      const many = refs.length > 1;
      crossover =
        `\n\nMERGE (crossover): ${many ? `${refs.length} additional parent genomes sit` : `a SECOND parent genome sits`} at:\n${listing}\n` +
        `Read any of those files to see each parent's design — do NOT edit them (the parent directories are ` +
        `read-only). Your goal is to COMBINE the strengths of parent 1 (this working directory) and the other ` +
        `parent${many ? "s" : ""} in ONE focused change here. Cherry-pick, merge sections, adopt one parent's ` +
        `naming while keeping another's rules — whatever you expect will beat every parent on the score.`;
    } catch { crossover = ""; }
  }

  const tail =
    "\n\nAfter making your change, output ONLY a single JSON object on the last line describing your change: " +
    '{"summary": "<one line: what you changed>", "reasoning": "<why you expect it to raise the composite score>"}';
  const prompt = fix
    ? "You are FIXING your previous edit to a skill in your current working directory — the files here ARE that " +
      "previous attempt, and it has a problem that MUST be fixed:\n\n" + fix + "\n\nFix it directly in this " +
      "directory (editing or creating files as needed), KEEPING your intended improvement, then stop — do NOT " +
      "try to run, test, or evaluate the skill; a separate harness scores it.\n\n" + briefing + tail
    : "You are improving a skill in your current working directory by making ONE focused change. " +
      "do NOT try to run, test, or evaluate the skill. Never leave a " +
      "pointer to a file you removed." + crossover + "\n\n" + briefing + tail;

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

  const { cmd, args: cargs } = claudeInvocation(["-p", prompt, "--dangerously-skip-permissions", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : [])]);
  const child = spawn(cmd, cargs, { cwd: outDir, windowsHide: true });

  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { const s = d.toString(); out += s; tee(s); });
  child.stderr.on("data", (d) => { const s = d.toString(); err += s; tee(`[stderr] ${s}`); });

  child.on("error", (e) => {
    // Spawn failure (e.g. the `claude` CLI not on PATH) — keep the JSON contract, surface why on stderr.
    process.stdout.write(JSON.stringify({ summary: null, reasoning: null }) + "\n");
    process.stderr.write(`claude-mutator: failed to spawn '${CLAUDE}': ${e.message}\n`);
    tee(`\n# spawn error: ${e.message}\n`);
    closeLog();
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    // The structured result line the loop parses (last JSON line of our stdout).
    const text = out.trim();
    const match = text.match(/\{[\s\S]*\}\s*$/);
    process.stdout.write((match ? match[0].replace(/\s+$/, "") : JSON.stringify({ summary: null, reasoning: null })) + "\n");

    // On failure, surface WHY on stderr — the loop relays our stderr into the attempt's note. Cover the
    // failure modes: killed by signal (the launcher's mutate-timeout) and a non-zero exit from claude
    // itself (relay claude's own stderr, falling back to a stdout tail).
    if (code !== 0) {
      const parts = [];
      if (signal) parts.push(`claude killed by signal ${signal} (likely the mutate timeout)`);
      const cstderr = err.trim();
      if (cstderr) parts.push(`claude stderr: ${cstderr.slice(-1500)}`);
      if (!cstderr && !signal) parts.push(`claude exited ${code} with no stderr; stdout tail: ${text.slice(-500) || "(empty)"}`);
      process.stderr.write("claude-mutator: " + parts.join(" | ") + "\n");
      tee(`\n# claude exited code=${code} signal=${signal || "none"}\n`);
    }
    closeLog();
    process.exit(code == null ? 1 : code);
  });
}

// Meta-skill distillation (pipeline §3): read the full attempt log and write cross-round LESSONS
// (which kinds of edits get kept/rejected on this suite) to --out. No file editing — claude's final
// response IS the lessons; we capture stdout and write it. Re-derived from the raw log each call
// (never shown the previous meta), so a wrong lesson can't persist through incremental edits.
function distill({ history, out, model, log }) {
  let briefing = "";
  try { briefing = fs.readFileSync(history, "utf-8"); } catch {}
  const prompt =
    "You are the OPTIMIZER-SIDE MEMORY of a skill-optimization loop. Below is the full log of edit " +
    "attempts against one skill, each KEPT or REJECTED by a measured score gate. Distill DURABLE LESSONS " +
    "about what works on this task suite: which edit patterns get KEPT, which get REJECTED, and which " +
    "failures persist across many attempts. Write 5-12 concise markdown bullets. Generalize across " +
    "attempts — patterns, not a restatement of individual rounds — and do not propose a specific next " +
    "edit. Do not use any tools. Respond with ONLY the bullet list.\n\n" + briefing;

  const logPath = log || null;
  let logFd = null;
  if (logPath) {
    try { logFd = fs.openSync(logPath, "w"); fs.writeSync(logFd, `# live claude distill transcript at ${new Date().toISOString()}\n\n`); }
    catch { logFd = null; }
  }
  const tee = (s) => { if (logFd != null) { try { fs.writeSync(logFd, s); } catch {} } };
  const closeLog = () => { if (logFd != null) { try { fs.closeSync(logFd); } catch {} logFd = null; } };

  const { cmd, args: cargs } = claudeInvocation(["-p", prompt, "--dangerously-skip-permissions", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : [])]);
  const child = spawn(cmd, cargs, { cwd: path.dirname(path.resolve(out)), windowsHide: true });

  let text = "";
  let err = "";
  child.stdout.on("data", (d) => { const s = d.toString(); text += s; tee(s); });
  child.stderr.on("data", (d) => { const s = d.toString(); err += s; tee(`[stderr] ${s}`); });

  child.on("error", (e) => {
    process.stderr.write(`claude-mutator: failed to spawn '${CLAUDE}': ${e.message}\n`);
    tee(`\n# spawn error: ${e.message}\n`);
    closeLog();
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    const lessons = text.trim();
    if (code === 0 && lessons) {
      try { fs.writeFileSync(out, lessons + "\n"); } catch (e) {
        process.stderr.write(`claude-mutator: cannot write ${out}: ${e.message}\n`);
        closeLog();
        process.exit(1);
      }
    } else if (code !== 0) {
      const parts = [];
      if (signal) parts.push(`claude killed by signal ${signal} (likely the distill timeout)`);
      if (err.trim()) parts.push(`claude stderr: ${err.trim().slice(-1500)}`);
      process.stderr.write("claude-mutator: " + (parts.join(" | ") || `claude exited ${code}`) + "\n");
      tee(`\n# claude exited code=${code} signal=${signal || "none"}\n`);
    }
    closeLog();
    process.exit(code == null ? 1 : code);
  });
}

const { sub, flags } = args();
if (sub === "mutate") mutate(flags);
else if (sub === "distill") distill(flags);
else {
  process.stderr.write(`claude-mutator: unknown subcommand ${sub}\n`);
  process.exit(2);
}
