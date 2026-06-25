#!/usr/bin/env node
// Single-command launcher for the skill mutator. It wires the env seams (data dir, build agent,
// mutator agent, skill-eval location) and then runs the merge loop — so you never have to export env
// vars by hand. Default mode is a zero-spend DRY run with the fakes; pass --real to spend tokens
// (real `claude` builds the cells, fakes/claude-mutator.mjs drives the edits).
//
//   node run.mjs [--real] [--data-dir <dir>] [--skill-eval <dir>] \
//                [--skill-dir <seed>] --suite <suite> [--holdout <suite>] \
//                [--model <id>] [--mutator-model <id>] [--replicates N] [--rounds N] [--keep]
//
// All loop flags (everything after the launcher flags) pass straight through to scripts/loop.js; see
// config.json for their defaults. Examples:
//   node run.mjs --suite clean-train --holdout clean-test          # dry run of the demo
//   node run.mjs --real --suite clean-train --holdout clean-test --replicates 5 --rounds 6
//
// Env override still works: any seam you set yourself (SKILL_EVAL_DATA_DIR, SKILL_EVAL_CLAUDE_BIN,
// SKILL_EVAL_MUTATOR_BIN, SKILL_EVAL_HOME) takes precedence over the launcher's defaults.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const has = (n) => process.argv.includes(n);

const real = has("--real");

// Data dir (skill-eval's sessions + index.db AND the mutator's genomes + variants.json live here).
// Defaults to ./data; pass --data-dir to isolate an experiment. Resolved to absolute.
const dataDir = path.resolve(arg("--data-dir") || process.env.SKILL_EVAL_DATA_DIR || path.join(ROOT, "data"));
process.env.SKILL_EVAL_DATA_DIR = dataDir;

// skill-eval location (the tool we drive). Default: the sibling checkout ../Skills/skill-eval.
if (arg("--skill-eval")) process.env.SKILL_EVAL_HOME = path.resolve(arg("--skill-eval"));

// Build + mutator agents. Env you set yourself wins; otherwise pick fakes (dry) or real (--real).
// Paths MUST be absolute: the build agent is spawned with cwd set to a cell dir.
const fake = (f) => path.join(ROOT, "fakes", f);
if (real) {
  if (!process.env.SKILL_EVAL_MUTATOR_BIN) process.env.SKILL_EVAL_MUTATOR_BIN = fake("claude-mutator.mjs");
  delete process.env.SKILL_EVAL_CLAUDE_BIN; // unset -> skill-eval uses the real `claude` for builds
} else {
  if (!process.env.SKILL_EVAL_CLAUDE_BIN) process.env.SKILL_EVAL_CLAUDE_BIN = fake("fake-claude.mjs");
  if (!process.env.SKILL_EVAL_MUTATOR_BIN) process.env.SKILL_EVAL_MUTATOR_BIN = fake("fake-mutator.mjs");
}

console.log(`[run] mode=${real ? "REAL — spends tokens" : "dry — fakes, zero spend"}`);
console.log(`[run] data-dir=${dataDir}`);
console.log(`[run] build-agent=${process.env.SKILL_EVAL_CLAUDE_BIN || "claude (real)"}`);
console.log(`[run] mutator-agent=${process.env.SKILL_EVAL_MUTATOR_BIN}`);
console.log("");

// Import AFTER the env is set (skill-eval reads SKILL_EVAL_DATA_DIR at module load), then await it.
const { runLoop } = await import(pathToFileURL(path.join(ROOT, "scripts", "loop.js")).href);
await runLoop();
