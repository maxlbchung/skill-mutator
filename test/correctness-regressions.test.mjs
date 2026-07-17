import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, WORK_LEASE_NAME } from "../scripts/db.js";
import { suiteContentHash, evaluationFingerprint } from "../scripts/identity.js";
import { evaluationArtifactsDir } from "../scripts/evaluator.js";
import { recoverableGeneration, deriveRunId } from "../scripts/loop.js";
import population from "../scripts/strategies/population.js";
import { validateStrategyOptions } from "../scripts/strategies/index.js";
import { validateLoadedSuite } from "../scripts/suite-contract.js";
import { additiveReplayOptions, roundCounts } from "../scripts/server.js";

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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
