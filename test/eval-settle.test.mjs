// Evaluation settling semantics (the 2026-07-08 mass-failure hardening):
//   - a pool-worker throw settles its cell 'failed' (never a forever-'building' row),
//   - finishEvaluation earns 'complete' only with every cell complete; failures settle 'partial',
//   - a 'partial' eval is resumable (completeEvaluation) and SELF-HEALS on the next request,
//   - an eval below minEvalCompleteness refuses to score (EvalIncompleteError) after one auto-retry,
//   - openDb repairs legacy damage: stuck building cells + 'complete' evals with failed cells.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Env seams must be set BEFORE the modules bake them in at import (config.js DATA_DIR,
// supervisor.js CLAUDE_BIN) — hence the dynamic imports below. SKILL_EVAL_REAP=0 keeps the
// evaluator's orphan sweep (a PowerShell process snapshot) out of unit tests.
process.env.SKILL_EVAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "settle-test-"));
process.env.SKILL_EVAL_CLAUDE_BIN = path.join(ROOT, "fakes", "fake-claude.mjs");
process.env.SKILL_EVAL_REAP = "0";

const { openDb } = await import("../scripts/db.js");
const { commitGenome } = await import("../scripts/genome.js");
const { makeEvaluator, EvalIncompleteError } = await import("../scripts/evaluator.js");
const { evaluate } = await import("../scripts/eval/evaluate.js");
const { makeLauncher } = await import("../scripts/sandbox/index.js");
const { loadSuite } = await import("../scripts/eval/suite.js");
const { loadConfig, DB_PATH, EVALS_DIR } = await import("../scripts/config.js");

const cfg = loadConfig();
const suiteDir = path.join(ROOT, "demo", "suites", "clean-train");
const suite = { dir: suiteDir, ...loadSuite(suiteDir) };
const N_TASKS = suite.tasks.length;
const seedHash = commitGenome(path.join(ROOT, "demo", "seed-skill-clean")).hash;
const MODEL = "claude-haiku-4-5-20251001";
let db = openDb(DB_PATH);

test("a pool-worker throw settles every cell 'failed' via onCell — no {error} results, no stuck 'building'", async () => {
  const seen = [];
  const boom = { mode: "none", run: async () => { throw new Error("spawn EAGAIN (out of memory)"); } };
  const res = await evaluate(path.join(ROOT, "demo", "seed-skill-clean"), suiteDir, {
    model: MODEL, replicates: 1, concurrency: 3, maxTurns: 5,
    workDir: path.join(EVALS_DIR, "worker-throw-test"), launcher: boom,
    onCell: (u) => seen.push(u),
  });
  assert.equal(res.cells.length, N_TASKS);
  for (const c of res.cells) {
    assert.equal(c.status, "failed", "every cell settles failed, not {error}");
    assert.equal(c.task == null, false);
  }
  const last = new Map(seen.map((u) => [u.task, u.status]));
  for (const [task, status] of last) assert.equal(status, "failed", `onCell settled ${task}`);
});

test("mass failure: one auto-retry, then EvalIncompleteError; the eval settles 'partial' and resumable", async () => {
  let calls = 0;
  const boom = { mode: "none", run: async () => { calls++; throw new Error("spawn EAGAIN"); } };
  const broken = makeEvaluator({ db, cfg, launcher: boom, models: [MODEL], replicates: 1, concurrency: 3, maxTurns: 5, keep: true });
  await assert.rejects(broken.ensureEvaluated(seedHash, suite), (e) => e instanceof EvalIncompleteError && e.info.failed === N_TASKS);
  assert.equal(calls, N_TASKS * 2, "the failed cells were retried exactly once before refusing");

  const found = db.completeEvaluation({ genomeHash: seedHash, suiteId: suite.suiteId, split: suite.split, model: MODEL, replicates: 1 });
  assert.equal(found.status, "partial", "settled with failures, not 'complete'");
  assert.equal(found.pendingCells.length, N_TASKS, "every failed cell is resumable");
  const cells = db.cellsFor(found.evalId);
  assert.ok(cells.every((c) => c.status === "failed"), "no cell left 'building'/'pending'");
});

test("self-heal: the next request resumes the SAME partial eval and completes it", async () => {
  const before = db.completeEvaluation({ genomeHash: seedHash, suiteId: suite.suiteId, split: suite.split, model: MODEL, replicates: 1 });
  const good = makeEvaluator({ db, cfg, launcher: makeLauncher({ ...cfg, sandbox: "none" }), models: [MODEL], replicates: 1, concurrency: 3, maxTurns: 10, keep: true });
  const evalId = await good.ensureEvaluated(seedHash, suite);
  assert.equal(evalId, before.evalId, "resumed in place, no duplicate evaluation row");
  const ev = db.evaluationById(evalId);
  assert.equal(ev.status, "complete", "healed to a real cache hit");
  assert.ok(db.cellsFor(evalId).every((c) => c.status === "complete"));
});

test("openDb repairs legacy damage: stuck 'building' cells settle 'failed', over-claimed 'complete' demotes to 'partial'", () => {
  // Hand-craft the pre-fix state: an eval marked 'complete' with a stuck building cell + a failed cell.
  const legacyId = db.insertEvaluation({ genomeHash: "deadbeef", suiteId: "legacy-suite", split: "train", model: "x-model", replicates: 1, tasks: ["t1", "t2", "t3"] });
  db.db.prepare(`UPDATE cells SET status = 'building' WHERE eval_id = ? AND task = 't1'`).run(legacyId);
  db.db.prepare(`UPDATE cells SET status = 'failed'   WHERE eval_id = ? AND task = 't2'`).run(legacyId);
  db.db.prepare(`UPDATE cells SET status = 'complete' WHERE eval_id = ? AND task = 't3'`).run(legacyId);
  db.db.prepare(`UPDATE evaluations SET status = 'complete' WHERE id = ?`).run(legacyId);
  db.close();

  db = openDb(DB_PATH); // the repair runs on every open, idempotently
  const statuses = Object.fromEntries(db.cellsFor(legacyId).map((c) => [c.task, c.status]));
  assert.equal(statuses.t1, "failed", "stuck building cell settled");
  assert.equal(statuses.t2, "failed");
  assert.equal(statuses.t3, "complete", "completed cell untouched");
  assert.equal(db.evaluationById(legacyId).status, "partial", "no longer masquerades as complete");
});

test("openDb repair never touches a LIVE ('running') evaluation's in-flight cells", () => {
  const liveId = db.insertEvaluation({ genomeHash: "cafef00d", suiteId: "live-suite", split: "train", model: "x-model", replicates: 1, tasks: ["t1"] });
  db.db.prepare(`UPDATE cells SET status = 'building' WHERE eval_id = ?`).run(liveId);
  db.close();

  db = openDb(DB_PATH);
  assert.equal(db.evaluationById(liveId).status, "running", "live eval untouched");
  assert.equal(db.cellsFor(liveId)[0].status, "building", "in-flight cell untouched");
  db.close();
});
