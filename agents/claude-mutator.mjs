#!/usr/bin/env node
// The REAL mutator agent: drives `claude -p` to implement the single-change contract
//   mutate --in <dir> --out <dir> --history <briefing.md> [--model <id>]
// Point SKILL_EVAL_MUTATOR_BIN at this for a real run; the dry run uses fakes/fake-mutator.mjs.
//
// It copies the incumbent skill into <out>, shows claude the change history briefing (objective +
// current scores + every prior kept/rejected attempt with its per-metric deltas), and asks for ONE
// focused change made by editing the files in place, ending with a {summary, reasoning} JSON line we
// relay back to the loop.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLAUDE = process.env.SKILL_EVAL_REAL_CLAUDE_BIN || "claude";
const MAX_TURNS = process.env.SKILL_EVAL_MUTATOR_MAX_TURNS || "100";

function args() {
  const a = process.argv.slice(2);
  const flags = {};
  for (let i = 1; i < a.length; i++) if (a[i].startsWith("--")) flags[a[i].slice(2)] = a[++i];
  return { sub: a[0], flags };
}

function mutate({ in: inDir, out: outDir, history, model }) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(inDir, outDir, { recursive: true });

  let briefing = "";
  try {
    briefing = fs.readFileSync(history, "utf-8");
  } catch {}

  const prompt =
    "You are improving a skill in your current working directory by making ONE focused change. The skill's " +
    "entry point is SKILL.md and supporting reference files sit alongside it. Edit the files directly. Do NOT " +
    "create or modify an eval/ directory, and never leave a pointer to a file you removed.\n\n" +
    briefing +
    "\n\nAfter editing, output ONLY a single JSON object on the last line describing your change: " +
    '{"summary": "<one line: what you changed>", "reasoning": "<why you expect it to raise the composite score>"}';

  const r = spawnSync(CLAUDE, ["-p", prompt, "--dangerously-skip-permissions", "--max-turns", MAX_TURNS, ...(model ? ["--model", model] : [])], {
    cwd: outDir,
    encoding: "utf-8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });

  const text = (r.stdout || "").trim();
  const match = text.match(/\{[\s\S]*\}\s*$/);
  process.stdout.write((match ? match[0].replace(/\s+$/, "") : JSON.stringify({ summary: null, reasoning: null })) + "\n");
  process.exit(r.status == null ? 1 : r.status);
}

const { sub, flags } = args();
if (sub === "mutate") mutate(flags);
else {
  process.stderr.write(`claude-mutator: unknown subcommand ${sub}\n`);
  process.exit(2);
}
