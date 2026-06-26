#!/usr/bin/env node
// Single-command launcher for the skill mutator (v2 — self-contained, no skill-eval at runtime). It
// wires the env seams (data dir, build agent, mutator agent) and then runs the merge loop — so you
// never have to export env vars by hand. Default mode is a zero-spend DRY run with the fakes; pass
// --real to spend tokens (real `claude` builds the cells, agents/claude-mutator.mjs drives the edits).
//
//   node run.mjs [--real] [--data-dir <dir>] [--serve] [--sandbox none|omnigent] \
//                [--skill-dir <seed>] --suite <suite> [--holdout <suite>] \
//                [--model <id>] [--mutator-model <id>] [--replicates N] [--rounds N] [--keep]
//
// All loop flags (everything after the launcher flags) pass straight through to scripts/loop.js; see
// config.json for their defaults. Examples:
//   node run.mjs --suite clean-train --holdout clean-test          # dry run of the demo
//   node run.mjs --real --suite clean-train --holdout clean-test --replicates 5 --rounds 6
//   node run.mjs --serve                                           # just the dashboard over mutator.db
//
// --serve starts the dashboard server over the unified mutator.db (poll-the-DB liveness) and, unless
// combined with a --suite, does NOT run the loop — it just serves. With a --suite, the loop runs and
// the server stays up afterward so you can inspect the run.
//
// Env override still works: any seam you set yourself (SKILL_EVAL_DATA_DIR, SKILL_EVAL_CLAUDE_BIN,
// SKILL_EVAL_MUTATOR_BIN) takes precedence over the launcher's defaults.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const has = (n) => process.argv.includes(n);

const real = has("--real");
const serve = has("--serve");
const suite = arg("--suite");

// Data dir (the mutator's unified store: mutator.db + genomes/ + evals/). Defaults to ./data; pass
// --data-dir to isolate an experiment. Resolved to absolute.
const dataDir = path.resolve(arg("--data-dir") || process.env.SKILL_EVAL_DATA_DIR || path.join(ROOT, "data"));
process.env.SKILL_EVAL_DATA_DIR = dataDir;

// Build + mutator agents. Env you set yourself wins; otherwise pick fakes (dry) or real (--real).
// Paths MUST be absolute: the build agent is spawned with cwd set to a cell dir. The zero-spend
// stand-ins live in fakes/; the REAL mutator driver (drives `claude -p`) lives in agents/.
const fake = (f) => path.join(ROOT, "fakes", f);
const agent = (f) => path.join(ROOT, "agents", f);
if (real) {
  if (!process.env.SKILL_EVAL_MUTATOR_BIN) process.env.SKILL_EVAL_MUTATOR_BIN = agent("claude-mutator.mjs");
  delete process.env.SKILL_EVAL_CLAUDE_BIN; // unset -> the supervisor uses the real `claude` for builds
} else {
  if (!process.env.SKILL_EVAL_CLAUDE_BIN) process.env.SKILL_EVAL_CLAUDE_BIN = fake("fake-claude.mjs");
  if (!process.env.SKILL_EVAL_MUTATOR_BIN) process.env.SKILL_EVAL_MUTATOR_BIN = fake("fake-mutator.mjs");
}

console.log(`[run] mode=${real ? "REAL — spends tokens" : "dry — fakes, zero spend"}`);
console.log(`[run] data-dir=${dataDir}`);
console.log(`[run] build-agent=${process.env.SKILL_EVAL_CLAUDE_BIN || "claude (real)"}`);
console.log(`[run] mutator-agent=${process.env.SKILL_EVAL_MUTATOR_BIN}`);
console.log("");

// Import AFTER the env is set (config.js reads SKILL_EVAL_DATA_DIR at module load).
let server = null;
if (serve) {
  const { startServer } = await import(pathToFileURL(path.join(ROOT, "scripts", "server.js")).href);
  const { openDb } = await import(pathToFileURL(path.join(ROOT, "scripts", "db.js")).href);
  const { loadConfig, DB_PATH } = await import(pathToFileURL(path.join(ROOT, "scripts", "config.js")).href);
  const db = openDb(DB_PATH);
  const { port } = await startServer(db, loadConfig());
  console.log(`[run] dashboard on http://localhost:${port}  (db: ${DB_PATH})\n`);
  server = { db, port };
}

if (suite || !serve) {
  const { runLoop } = await import(pathToFileURL(path.join(ROOT, "scripts", "loop.js")).href);
  await runLoop();
  if (server) console.log(`\n[run] loop done — dashboard still serving on http://localhost:${server.port} (Ctrl+C to stop)`);
}
