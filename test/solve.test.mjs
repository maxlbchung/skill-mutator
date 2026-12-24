// solve.js: the one-time solve phase — the MUTATOR model solves the train tasks bare (control
// condition), graded by the suite's own grader, with per-task retries and an abort floor. Driven
// end-to-end against the demo clean-train suite with fake-claude in STRONG mode (applies all rules
// with no ./skill/ present; scriptable imperfection via SKILL_EVAL_FAKE_SOLVE_* knobs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Env seams must be set BEFORE the modules bake them in at import (config.js DATA_DIR,
// supervisor.js CLAUDE_BIN) — hence the dynamic imports below.
process.env.SKILL_EVAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "solve-test-"));
process.env.SKILL_EVAL_CLAUDE_BIN = path.join(ROOT, "fakes", "fake-claude.mjs");

const { ensureSolved } = await import("../scripts/solve.js");
const { commitGenome } = await import("../scripts/genome.js");
const { openDb } = await import("../scripts/db.js");
const { makeLauncher } = await import("../scripts/sandbox/index.js");
const { loadSuite } = await import("../scripts/eval/suite.js");
const { loadConfig, DB_PATH, SOLVE_DIR } = await import("../scripts/config.js");

const cfg = loadConfig();
const launcher = makeLauncher({ ...cfg, sandbox: "none" });
const suiteDir = path.join(ROOT, "demo", "suites", "clean-train");
const suite = { dir: suiteDir, ...loadSuite(suiteDir) };
const TASKS = suite.tasks.map((t) => t.id); // t1..t6
const seedHash = commitGenome(path.join(ROOT, "demo", "seed-skill-clean")).hash;
const db = openDb(DB_PATH);
const MUTATOR = "claude-opus-4-8"; // fake-claude's default strong model

const solveArgs = (runId, extra = {}) => ({
  db, cfg, launcher, runId, seedHash, suite, mutatorModel: MUTATOR,
  concurrency: 4, maxTurns: 10, solveAttempts: 3, solveMinScore: 0.7, ...extra,
});

test("happy path: every task solved in one attempt; rows, best flags, evidence, transcripts", async () => {
  db.startRun({ id: "solve-a", status: "running" });
  const r = await ensureSolved(solveArgs("solve-a"));
  assert.equal(r.ok, true);

  const rows = db.solutionsFor("solve-a");
  assert.equal(rows.length, TASKS.length); // one attempt each
  for (const row of rows) {
    assert.equal(row.attempt, 0);
    assert.ok(row.score >= 0.999, `${row.task} solved (got ${row.score})`);
    assert.equal(row.best, 1);
    assert.match(row.evidence, /\[thinking\]/); // the demonstration keeps the reasoning
    assert.match(row.evidence, /how it was solved/);
    assert.ok(fs.existsSync(row.transcript_path), "transcript retained on disk");
    assert.ok(row.transcript_path.includes(path.join("solve", "solve-a")), "under data/solve/<runId>/");
    assert.ok(row.cost > 0, "mutator-model cost recorded");
    assert.ok(JSON.parse(row.tests_json).length >= 1);
  }
  assert.equal(db.runById("solve-a").solve_status, "complete");
  // no evaluations/cells pollution: solve bypasses the cached evaluator entirely
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM evaluations").get().n, 0);
});

test("resume: a second call is a zero-work no-op", async () => {
  const before = db.solutionsFor("solve-a").length;
  const r = await ensureSolved(solveArgs("solve-a"));
  assert.equal(r.ok, true);
  assert.equal(db.solutionsFor("solve-a").length, before); // no new rows, no new attempts
});

test("per-task retry: a flaky task re-runs alone and solves on attempt 1", async () => {
  process.env.SKILL_EVAL_FAKE_SOLVE_FLAKY_TASK = "t3";
  process.env.SKILL_EVAL_FAKE_SOLVE_PASS_AT = "1";
  try {
    db.startRun({ id: "solve-b", status: "running" });
    const r = await ensureSolved(solveArgs("solve-b"));
    assert.equal(r.ok, true);
    const rows = db.solutionsFor("solve-b");
    assert.equal(rows.filter((x) => x.task === "t3").length, 2); // attempt 0 imperfect, attempt 1 solved
    for (const t of TASKS.filter((t) => t !== "t3")) {
      assert.equal(rows.filter((x) => x.task === t).length, 1, `${t} was skipped on the retry pass`);
    }
    const bests = db.bestSolutions("solve-b");
    const t3 = bests.find((x) => x.task === "t3");
    assert.equal(t3.attempt, 1);
    assert.ok(t3.score >= 0.999);
    assert.equal(db.runById("solve-b").solve_status, "complete");
  } finally {
    delete process.env.SKILL_EVAL_FAKE_SOLVE_FLAKY_TASK;
    delete process.env.SKILL_EVAL_FAKE_SOLVE_PASS_AT;
  }
});

test("abort: a task that never reaches solveMinScore refuses the run", async () => {
  process.env.SKILL_EVAL_FAKE_SOLVE_FAIL_TASK = "t2";
  try {
    db.startRun({ id: "solve-c", status: "running" });
    const r = await ensureSolved(solveArgs("solve-c", { solveAttempts: 2, solveMinScore: 0.999 }));
    assert.equal(r.ok, false);
    assert.match(r.message, /not capable enough/);
    assert.match(r.message, /task t2/);
    assert.match(r.message, /--solve-min-score 0.999/);
    assert.equal(db.solutionsFor("solve-c").filter((x) => x.task === "t2").length, 2); // used every attempt
    assert.equal(db.runById("solve-c").solve_status, "aborted");
    // deterministic re-abort on an unchanged resume (no further spend: all attempts consumed)
    const again = await ensureSolved(solveArgs("solve-c", { solveAttempts: 2, solveMinScore: 0.999 }));
    assert.equal(again.ok, false);
    assert.equal(db.solutionsFor("solve-c").length, TASKS.length + 1); // unchanged
  } finally {
    delete process.env.SKILL_EVAL_FAKE_SOLVE_FAIL_TASK;
  }
});

test("an outage uses up no attempts and gives no verdict; the next call carries on where it stopped", async () => {
  const flag = path.join(process.env.SKILL_EVAL_DATA_DIR, "outage");
  process.env.SKILL_EVAL_FAKE_OUTAGE = flag;
  try {
    db.startRun({ id: "solve-d", status: "running" });
    fs.writeFileSync(flag, "");
    const r = await ensureSolved(solveArgs("solve-d", { solveAttempts: 1 }));
    assert.equal(r.ok, false);
    assert.equal(r.outage, true);
    assert.match(r.message, /529/);
    assert.doesNotMatch(r.message, /not capable/);
    assert.equal(db.solutionsFor("solve-d").length, 0);
    assert.notEqual(db.runById("solve-d").solve_status, "aborted");
    fs.rmSync(flag);
    assert.equal((await ensureSolved(solveArgs("solve-d", { solveAttempts: 1 }))).ok, true);
    assert.ok(db.solutionsFor("solve-d").every((s) => s.attempt === 0));
  } finally {
    delete process.env.SKILL_EVAL_FAKE_OUTAGE;
  }
});

test("solutions DB plumbing: best-flag ties -> earliest attempt; deleteRun cascades", () => {
  db.startRun({ id: "solve-db", status: "running" });
  db.saveSolution("solve-db", { task: "x", attempt: 0, score: 0.5 });
  db.saveSolution("solve-db", { task: "x", attempt: 1, score: 0.9 });
  db.saveSolution("solve-db", { task: "x", attempt: 2, score: 0.9 }); // tie with attempt 1
  db.saveSolution("solve-db", { task: "y", attempt: 0, score: null }); // failed cell — never best over a real score
  db.saveSolution("solve-db", { task: "y", attempt: 1, score: 0.1 });
  db.markBestSolutions("solve-db");
  const best = db.bestSolutions("solve-db");
  assert.deepEqual(best.map((b) => [b.task, b.attempt]), [["x", 1], ["y", 1]]);

  db.deleteRun("solve-db");
  assert.equal(db.solutionsFor("solve-db").length, 0);
  assert.equal(db.runById("solve-db"), null);
});

test.after(() => db.close());
