// score.js over a real (temp-file) mutator.db: rawScores / composite read only completed SKILL
// cells; db.testStatsFor aggregates per-(task, test) means for the briefing's failure evidence.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../scripts/db.js";
import { rawScores, composite, scoreEvaluation, perTaskScores } from "../scripts/score.js";
import { defaultCompositeFrom } from "../scripts/formulas.js";

const cfg = {
  pricing: { weights: { input: 1, cacheCreation: 1, cacheRead: 1, output: 1 }, inputPerMTok: { m1: 1.0 } },
};

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "score-test-"));
  return openDb(path.join(dir, "mutator.db"));
}

function seedEvaluation(db) {
  const evalId = db.insertEvaluation({
    genomeHash: "g1",
    suiteId: "s",
    split: "train",
    model: "m1",
    replicates: 2,
    conditions: ["skill"],
    tasks: ["t1", "t2"],
  });
  const tokens = { input_tokens: 1000, cache_creation_tokens: 0, cache_read_tokens: 0, output_tokens: 0, steps: 3 };
  // t1 perfect on both replicates; t2 fails "dedupe" (0) on both, passes "trim" (1).
  for (const rep of [0, 1]) {
    db.writeCellBuild(evalId, { condition: "skill", task: "t1", replicate: rep }, tokens, "grading");
    db.ingestCellTests(evalId, { condition: "skill", task: "t1", replicate: rep }, { scoreSum: 2, total: 2, tests: [{ name: "trim", score: 1 }, { name: "dedupe", score: 1 }] });
    db.writeCellBuild(evalId, { condition: "skill", task: "t2", replicate: rep }, tokens, "grading");
    db.ingestCellTests(evalId, { condition: "skill", task: "t2", replicate: rep }, { scoreSum: 1, total: 2, tests: [{ name: "trim", score: 1 }, { name: "dedupe", score: 0 }] });
  }
  db.finishEvaluation(evalId);
  return evalId;
}

test("rawScores means over completed skill cells; composite applies seed-normalized weights", () => {
  const db = freshDb();
  const evalId = seedEvaluation(db);
  const raw = rawScores(db, cfg, evalId);
  assert.equal(raw.n, 4);
  assert.equal(raw.eval, 0.75); // (1 + 0.5) / 2
  assert.equal(raw.steps, 3);
  assert.ok(Math.abs(raw.cost - 0.001) < 1e-12); // 1000 tokens @ 1/MTok, flat weights

  const ref = { cost: raw.cost, steps: raw.steps };
  // v4: the reducer is a formula; the default formula reproduces the old wCost/wSteps math.
  const formula = defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 });
  assert.ok(Math.abs(composite(raw, ref, formula) - (0.75 - 0.1 - 0.02)) < 1e-12);
  const rec = scoreEvaluation(db, cfg, evalId, ref, formula);
  assert.equal(rec.eval, 0.75);
  db.close();
});

test("perTaskScores yields task-aligned means + composites for the paired gate", () => {
  const db = freshDb();
  const evalId = seedEvaluation(db);
  const raw = rawScores(db, cfg, evalId);
  const ref = { cost: raw.cost, steps: raw.steps };
  const formula = defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 });
  const per = perTaskScores(db, cfg, evalId, ref, formula);
  assert.deepEqual(per.map((t) => t.task), ["t1", "t2"]);
  assert.equal(per[0].eval, 1);   // t1 perfect on both replicates
  assert.equal(per[1].eval, 0.5); // t2 half marks
  // cost/steps are uniform across cells → each task normalizes to the seed exactly (1.0)
  assert.ok(Math.abs(per[0].composite - (1 - 0.1 - 0.02)) < 1e-12);
  assert.ok(Math.abs(per[1].composite - (0.5 - 0.1 - 0.02)) < 1e-12);
  // the mean of per-task composites equals the aggregate composite (linear reduction, balanced cells)
  const agg = composite(raw, ref, formula);
  assert.ok(Math.abs((per[0].composite + per[1].composite) / 2 - agg) < 1e-12);
  db.close();
});

test("testStatsFor aggregates per-(task, test) means across replicates, skill cells only", () => {
  const db = freshDb();
  const evalId = seedEvaluation(db);
  const stats = db.testStatsFor(evalId);
  const key = (r) => `${r.task}/${r.name}`;
  const byKey = Object.fromEntries(stats.map((r) => [key(r), r]));
  assert.equal(byKey["t1/trim"].mean_score, 1);
  assert.equal(byKey["t2/dedupe"].mean_score, 0);
  assert.equal(byKey["t2/dedupe"].n, 2); // both replicates
  assert.equal(stats.length, 4);
  db.close();
});
