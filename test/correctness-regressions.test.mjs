import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { loadConfig } from "../scripts/config.js";
import { openDb, WORK_LEASE_NAME } from "../scripts/db.js";
import { suiteContentHash, evaluationFingerprint } from "../scripts/identity.js";
import { evaluationArtifactsDir } from "../scripts/evaluator.js";
import { OUTAGE_NOTE, recoverableGeneration, deriveRunId, seedRefs } from "../scripts/loop.js";
import population, { childDraws } from "../scripts/strategies/population.js";
import { validateStrategyOptions } from "../scripts/strategies/index.js";
import { validateLoadedSuite } from "../scripts/suite-contract.js";
import { additiveReplayOptions, roundCounts, roundView, testIsCurrent } from "../scripts/server.js";
import { defaultCompositeFrom } from "../scripts/formulas.js";
import { championAttempt } from "../scripts/champion.js";

process.env.SKILL_EVAL_CLAUDE_BIN = "fakes/fake-claude.mjs"; // fingerprints name the build agent; don't require a real one

test("suite/evaluator identity changes when suite bytes or execution limits change", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-identity-"));
  try {
    fs.writeFileSync(path.join(dir, "suite.md"), "one");
    const one = suiteContentHash(dir);
    fs.writeFileSync(path.join(dir, "suite.md"), "two");
    const two = suiteContentHash(dir);
    assert.notEqual(one, two);
    const a = evaluationFingerprint({ suiteHash: two, maxTurns: 10, buildTimeoutMs: 100, buildHeartbeatMs: 50 });
    const b = evaluationFingerprint({ suiteHash: two, maxTurns: 11, buildTimeoutMs: 100, buildHeartbeatMs: 50 });
    assert.notEqual(a, b);
    assert.notEqual(a, evaluationFingerprint({ suiteHash: two, maxTurns: 10, buildTimeoutMs: 100, buildHeartbeatMs: 50, sandbox: "omnigent" }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an agent whose version can't be read stops the launch instead of becoming a new identity", () => {
  const was = process.env.SKILL_EVAL_CLAUDE_BIN;
  process.env.SKILL_EVAL_CLAUDE_BIN = "no-such-agent-binary";
  try { assert.throws(() => evaluationFingerprint({ suiteHash: "x", maxTurns: 1 }), /cannot identify the agent "no-such-agent-binary"/); }
  finally { process.env.SKILL_EVAL_CLAUDE_BIN = was; }
});

test("artifact directories isolate model, replicates, and evaluator fingerprint", () => {
  const base = { hash: "a".repeat(64), suiteId: "clean-val", split: "val", model: "m1", replicates: 2, fingerprint: "b".repeat(64) };
  const dirs = [
    evaluationArtifactsDir(base),
    evaluationArtifactsDir({ ...base, model: "m2" }),
    evaluationArtifactsDir({ ...base, replicates: 3 }),
    evaluationArtifactsDir({ ...base, fingerprint: "c".repeat(64) }),
  ];
  assert.equal(new Set(dirs).size, dirs.length);
});

test("DB cache lookup includes the evaluation fingerprint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-db-identity-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    const common = { genomeHash: "g", suiteId: "s", split: "val", model: "m", replicates: 1 };
    const id = db.insertEvaluation({ ...common, evalFingerprint: "fp-a", tasks: ["t"] });
    db.ingestCellTests(id, { condition: "skill", task: "t", replicate: 0 }, { scoreSum: 1, total: 1, tests: [{ name: "ok", score: 1 }] });
    db.finishEvaluation(id);
    assert.equal(db.completeEvaluation({ ...common, evalFingerprint: "fp-a" }).evalId, id);
    assert.equal(db.completeEvaluation({ ...common, evalFingerprint: "fp-b" }), null);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("run execution contract forks identity", () => {
  const base = { suite: "train", val: "val", holdout: "test", models: ["m"], replicates: 1, weights: {}, seedHash: "seed" };
  const a = deriveRunId({ ...base, execution: { suiteHash: "a", mutatorModel: "strong" } });
  assert.equal(a, deriveRunId({ ...base, execution: { mutatorModel: "strong", suiteHash: "a" } }));
  assert.notEqual(a, deriveRunId({ ...base, execution: { suiteHash: "b", mutatorModel: "strong" } }));
  assert.notEqual(a, deriveRunId({ ...base, execution: { suiteHash: "a", mutatorModel: "other" } }));
});

test("work lease serializes independent workers and can be released", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-lease-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    assert.equal(db.acquireLease(WORK_LEASE_NAME, { owner: "a", pid: 1, runId: "r1" }), true);
    assert.equal(db.acquireLease(WORK_LEASE_NAME, { owner: "b", pid: 2, runId: "r2" }), false);
    assert.equal(db.activeLease(WORK_LEASE_NAME).run_id, "r1");
    db.releaseLease(WORK_LEASE_NAME, "a");
    assert.equal(db.acquireLease(WORK_LEASE_NAME, { owner: "b", pid: 2, runId: "r2" }), true);
    db.releaseLeaseForPid(WORK_LEASE_NAME, 2);
    assert.equal(db.activeLease(WORK_LEASE_NAME), null);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("deleteRun removes run-scoped test timeline rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-delete-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    db.startRun({ id: "r", status: "complete" });
    db.insertTestRun({ runId: "r", suiteId: "test", genomeHash: "g", round: 0, replicates: 1 });
    db.deleteRun("r");
    assert.deepEqual(db.testRunsFor("r"), []);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("population admits only the first duplicate child and never re-admits an existing member", () => {
  const ctx = { state: { pool: [{ hash: "seed", composite: 0.5 }] }, incumbent: { candidateHash: "seed", scores: { composite: 0.5 } }, strategyOpts: { pool: 4 } };
  const result = (hash, composite) => ({ cand: { hash }, scored: { avg: { composite } } });
  let out = population.integrateRound(ctx, [result("child", 0.8), result("child", 0.8)]);
  assert.deepEqual(out.keeps.map((k) => k.kept), [true, false]);
  out = population.integrateRound(ctx, [result("seed", 0.9)]);
  assert.deepEqual(out.keeps.map((k) => k.kept), [false]);
});

test("only unsettled multi-candidate generations resume", () => {
  const rows = [
    { round: 0, sequence: 0, accepted: 1 },
    { round: 1, sequence: 0, accepted: 0 },
    { round: 1, sequence: 1, accepted: null, candidate_hash: "g" },
  ];
  assert.equal(recoverableGeneration(rows, "branching").round, 1);
  assert.equal(recoverableGeneration(rows, "population").rows.length, 2);
  assert.equal(recoverableGeneration(rows, "greedy"), null);
  // greedy resumes exactly one kind of open round: the one it stopped because the environment was down
  const stopped = rows.map((r) => (r.accepted == null ? { ...r, note: `${OUTAGE_NOTE}: API Error 529` } : r));
  assert.equal(recoverableGeneration(stopped, "greedy").round, 1);
  assert.equal(recoverableGeneration(rows.map((r) => ({ ...r, accepted: r.accepted ?? 0 })), "branching"), null);
});

test("suite and strategy contracts reject malformed values", () => {
  const valid = { legacy: false, suiteId: "clean-val", split: "val", tasks: [{ id: "A", inputs: [], required: [], elements: [] }] };
  assert.equal(validateLoadedSuite(structuredClone(valid), "x").suiteId, "clean-val");
  assert.throws(() => validateLoadedSuite({ ...structuredClone(valid), tasks: [{ ...valid.tasks[0], id: "CON" }] }, "x"), /Windows-safe/);
  assert.throws(() => validateLoadedSuite({ ...structuredClone(valid), tasks: [{ ...valid.tasks[0], inputs: [42] }] }, "x"), /non-empty strings/);
  assert.equal(validateStrategyOptions("branching", { width: 0 }).ok, false);
  assert.equal(validateStrategyOptions("population", { pool: 4, children: 2, crossoverRate: 2 }).ok, false);
});

test("dashboard replay preserves dry mode and round counts are per generation", () => {
  assert.equal(additiveReplayOptions({ real: false, suite: "x" }, 9).real, false);
  assert.equal(additiveReplayOptions({ real: true, suite: "x" }, 9).real, true);
  assert.equal(additiveReplayOptions({ suite: "x" }, 9).real, false);
  const counts = roundCounts([
    { round: 0, accepted: 1 },
    { round: 1, sequence: 0, accepted: 1 },
    { round: 1, sequence: 1, accepted: 0 },
    { round: 2, sequence: 0, accepted: null },
    { round: 2, sequence: 1, accepted: 0 },
  ]);
  assert.deepEqual(counts, { total: 3, done: 2, kept: 2 });
});

test("val_composite: written with an outcome, never wiped by a later one that omits it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-valcomp-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    db.recordAttempt({ runId: "r", round: 0, candidateHash: "seed", accepted: true });
    db.recordAttempt({ runId: "r", round: 1, candidateHash: "c", parentHash: "seed" });
    db.setAttemptOutcome("r", 0, { accepted: true, valComposite: 0.5 });
    db.setAttemptOutcome("r", 1, 0, { accepted: true, valComposite: 0.4, note: "tie" });
    db.setAttemptOutcome("r", 1, 0, { accepted: true });
    const rows = db.attemptsFor("r");
    assert.deepEqual(rows.map((a) => a.val_composite), [0.5, 0.4]);
    assert.equal(championAttempt(rows).candidate_hash, "seed");
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("stores from before val_composite open, keep their rows, and keep the last-kept champion", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-oldstore-"));
  const file = path.join(dir, "mutator.db");
  try {
    // the pre-v4 shape: PK (run_id, round), so opening also takes the table-rebuild path
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE attempts (run_id TEXT NOT NULL, round INTEGER NOT NULL, candidate_hash TEXT, parent_hash TEXT,
      summary TEXT, reasoning TEXT, eval REAL, cost REAL, steps REAL, composite REAL,
      d_eval REAL, d_cost REAL, d_steps REAL, d_composite REAL, accepted INTEGER, note TEXT, created_at TEXT, PRIMARY KEY (run_id, round));
      INSERT INTO attempts (run_id, round, candidate_hash, composite, accepted) VALUES ('r', 0, 'seed', 0.5, 1), ('r', 1, 'k', 0.4, 1)`);
    raw.close();
    for (let open = 0; open < 2; open++) { // the migration is idempotent
      const db = openDb(file);
      const rows = db.attemptsFor("r");
      assert.deepEqual(rows.map((a) => [a.candidate_hash, a.val_composite]), [["seed", null], ["k", null]]);
      assert.equal(championAttempt(rows).candidate_hash, "k");
      db.recordAttempt({ runId: "r2", round: open, candidateHash: "x", accepted: true, valComposite: 0.9 });
      assert.equal(db.attemptsFor("r2")[open].val_composite, 0.9);
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("missing seed refs are an error for exactly the metrics the formula normalizes", () => {
  const composite = defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 });
  assert.deepEqual(seedRefs({ m: { cost: 0.003, steps: 4 } }, ["m"], composite, "train"), { m: { cost: 0.003, steps: 4 } });
  assert.throws(() => seedRefs({}, ["m"], composite, "train"), /no seed cost for m on train/);
  assert.throws(() => seedRefs({ m: { cost: 0.003, steps: null } }, ["m"], composite, "train"), /no seed steps/);
  const pureEval = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] };
  assert.deepEqual(seedRefs({}, ["m"], pureEval, "train"), { m: { cost: 1, steps: 1 } });
  assert.doesNotThrow(() => seedRefs({ m: { cost: 0.003, steps: null } }, ["m"], defaultCompositeFrom({ wCost: 0.1, wSteps: 0 }), "train"));
});

test("a finished test point stops counting once the suite it measured has moved on", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-teststale-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    const run = { id: "r", replicates: 2 };
    const at = { suiteId: "test", split: "test", model: "m", replicates: 2, tasks: ["t"] };
    const measure = (genomeHash, evalFingerprint, day) => {
      const seq = db.insertTestRun({ runId: "r", suiteId: "test", genomeHash, round: 0, replicates: 2 });
      const id = db.insertEvaluation({ ...at, genomeHash, evalFingerprint });
      db.db.prepare(`UPDATE evaluations SET created_at = ? WHERE id = ?`).run(`2026-01-0${day}T00:00:00.000Z`, id);
      db.finishTestRun("r", seq, "complete");
    };
    const current = () => db.testRunsFor("r").map((t) => testIsCurrent(db, run, ["m"], t));
    measure("a", "fp1", 1);
    measure("b", "fp1", 2);
    assert.deepEqual(current(), [true, true]);
    measure("a", "fp2", 3); // the suite was edited, then "a" re-tested
    assert.deepEqual(current(), [true, false, true], "b's old measurement is out of date; a's genome is measured again");
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("population: planning a generation again draws the same parents; other rounds, children and runs differ", () => {
  const pool = ["a", "b", "c", "d"].map((hash, i) => ({ hash, composite: 1 - i / 10 }));
  const plan = (runId, round) => population.planRound({ runId, round, strategyOpts: { children: 6, crossoverRate: 0.5 }, state: { pool } })
    .candidates.map((c) => [c.parentHash, ...c.refHashes].join("+"));
  assert.deepEqual(plan("r", 3), plan("r", 3));
  const rounds = Array.from({ length: 200 }, (_, i) => plan("r", i));
  assert.equal(new Set(rounds.map(String)).size, 200, "each round is its own draw");
  assert.notDeepEqual(plan("r", 3), plan("s", 3));
  // the draws still follow the documented odds: rank 1 of 4 is picked 4/10 of the time, half are crossovers
  const all = rounds.flat();
  const share = (f) => all.filter(f).length / all.length;
  assert.ok(Math.abs(share((c) => c[0] === "a") - 0.4) < 0.05, `rank-1 share ${share((c) => c[0] === "a")}`);
  assert.ok(Math.abs(share((c) => c.includes("+")) - 0.5) < 0.05, `crossover share ${share((c) => c.includes("+"))}`);
  assert.ok(all.every((c) => new Set(c.split("+")).size === c.split("+").length), "no child is crossed with its own parent");
  const draw = childDraws("r", 1, 0);
  assert.notEqual(draw(), draw());
});

test("the round view scores a test on the seed's train footing at any test replicate count", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-roundtest-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    const formula = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }, { metric: "steps", coefficient: -0.1, normalize: "seed" }] };
    db.startRun({ id: "r", seedHash: "seed", suite: "train", model: "m", models: "m", replicates: 4, formula });
    const measure = (genomeHash, suiteId, replicates, score, steps) => {
      const id = db.insertEvaluation({ genomeHash, suiteId, split: suiteId, model: "m", replicates, tasks: ["t"] });
      db.db.prepare(`UPDATE cells SET status = 'complete', score_sum = ?, total = 1, steps = ? WHERE eval_id = ?`).run(score, steps, id);
      db.db.prepare(`UPDATE evaluations SET status = 'complete' WHERE id = ?`).run(id);
    };
    measure("seed", "train", 4, 0.5, 10);
    db.recordAttempt({ runId: "r", round: 0, candidateHash: "seed", accepted: true });
    db.recordAttempt({ runId: "r", round: 1, candidateHash: "k", parentHash: "seed", accepted: true });
    for (const replicates of [4, 2]) { // the run's own count, then a cheaper test
      measure("seed", "test", replicates, 0.6, 20);
      measure("k", "test", replicates, 0.8, 30);
      db.finishTestRun("r", db.insertTestRun({ runId: "r", suiteId: "test", genomeHash: "k", round: 1, replicates }), "complete");
      const { testScore } = roundView(db, "r", 1, null, null, loadConfig());
      assert.ok(Math.abs(testScore.composite - (0.8 - 0.1 * 30 / 10)) < 1e-9, `${replicates} replicates: ${testScore.composite}`);
      assert.ok(Math.abs(testScore.d_composite - 0.1) < 1e-9);
    }
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
