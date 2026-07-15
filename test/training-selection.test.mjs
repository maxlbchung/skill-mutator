import test from "node:test";
import assert from "node:assert/strict";
import { trainingSelections } from "../scripts/loop.js";
import greedy from "../scripts/strategies/greedy.js";
import branching from "../scripts/strategies/branching.js";
import population from "../scripts/strategies/population.js";

const scored = (hash, composite, delta = composite) => ({
  ok: true,
  cand: { hash },
  scored: { avg: { composite, cost: 1 } },
  deltas: { composite: delta },
});

const ctx = {
  incumbent: { candidateHash: "seed" },
  minImprovement: 0,
  gateZ: 0,
  strategyOpts: {},
  state: {},
};

test("greedy: a rejected candidate is still trained — the serial lineage needs the delta", () => {
  const results = [scored("worse", 0.4, -0.1)];
  const outcome = greedy.integrateRound(ctx, results);
  assert.equal(outcome.keeps[0].kept, false);
  assert.deepEqual(trainingSelections(outcome, results).map((x) => x.index), [0]);
});

test("branching: validation ranks all siblings, but only its winner is trained", () => {
  const results = [
    scored("middle", 0.6, 0.1),
    scored("winner", 0.8, 0.3),
    scored("lowest", 0.5, 0),
  ];
  const outcome = branching.integrateRound(ctx, results);
  assert.deepEqual(trainingSelections(outcome, results).map((x) => x.index), [1]);
});

test("population: only validation-surviving children are trained and integration is side-effect-free", () => {
  const popCtx = {
    ...ctx,
    strategyOpts: { pool: 2 },
    state: { pool: [{ hash: "seed", composite: 0.5 }] },
  };
  const results = [scored("winner", 0.8, 0.3), scored("loser", 0.4, -0.1)];
  const before = structuredClone(popCtx.state.pool);
  const outcome = population.integrateRound(popCtx, results);

  assert.deepEqual(trainingSelections(outcome, results).map((x) => x.index), [0]);
  assert.deepEqual(popCtx.state.pool, before);
  assert.deepEqual(outcome.poolSnapshot.map((x) => x.hash), ["winner", "seed"]);
});

test("already-trained or train-failed selections are not purchased twice", () => {
  const results = [
    { ...scored("done", 0.9), displayScored: { avg: { composite: 0.9 } } },
    { ...scored("failed", 0.8), trainingError: new Error("partial") },
  ];
  const outcome = { keeps: [{ index: 0, kept: true }, { index: 1, kept: true }] };
  assert.deepEqual(trainingSelections(outcome, results), []);
});
