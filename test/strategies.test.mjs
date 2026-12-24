// What each strategy TELLS the history about a candidate (integrateRound's keep notes), and the hints
// the driver rebuilds on resume. Selection/training policy lives in training-selection.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import greedy from "../scripts/strategies/greedy.js";
import branching from "../scripts/strategies/branching.js";
import population from "../scripts/strategies/population.js";

const scored = (hash, composite, d = 0.05, extra = {}) => ({
  ok: true,
  cand: { hash },
  scored: { avg: { composite, cost: 1 } },
  deltas: { composite: d },
  paired: { mean: d, se: 0.02, n: 10, df: 40 },
  ...extra,
});
const ctx = (over = {}) => ({ round: 2, incumbent: { candidateHash: "seed" }, minImprovement: 0, gateZ: 1, strategyOpts: {}, state: {}, ...over });

test("greedy: win, tie and loss each reach the history under their own verdict", () => {
  const verdictOf = (d) => greedy.integrateRound(ctx(), [scored("c", 0.5 + d, d)]).keeps[0];
  assert.deepEqual([0.05, 0.005, -0.05].map((d) => [verdictOf(d).kept, verdictOf(d).verdict]), [[true, "win"], [true, "tie"], [false, "loss"]]);
  for (const d of [0.05, 0.005, -0.05]) assert.match(verdictOf(d).note, /^verdict (WIN|TIE|LOSS): .*SE 0\.0200, paired over 10 tasks/);
});

test("branching: a losing sibling is told it was outranked, not that it failed the gate", () => {
  const { keeps } = branching.integrateRound(ctx(), [scored("mid", 0.6), { ok: false }, scored("top", 0.8, 0.1), scored("twin", 0.8, 0.1)]);
  assert.deepEqual(keeps.map((k) => k.kept), [false, false, true, false]);
  assert.match(keeps[0].note, /^not selected: sibling c2 scored higher by 0\.2000; not gated itself/);
  assert.equal(keeps[1].note, null, "a candidate that never scored keeps its own failure note");
  assert.match(keeps[2].note, /^verdict WIN/);
  assert.match(keeps[3].note, /^not selected: tied with sibling c2/);
});

test("population: every child learns its pool placement AND how it compares with its parent", () => {
  const state = { pool: [{ hash: "lead", composite: 0.9 }, { hash: "old", composite: 0.5 }] };
  const { keeps } = population.integrateRound(ctx({ strategyOpts: { pool: 2 }, state }), [
    scored("in", 0.7, 0.2),
    scored("in", 0.7, 0.2), // duplicate sibling
    scored("lead", 0.9, 0.01), // re-submits a pool member
    scored("out", 0.6, 0.1), // beat its (weak) parent, still evicted
    scored("worse", 0.4, -0.1),
  ]);
  assert.deepEqual(keeps.map((k) => k.kept), [true, false, false, false, false]);
  assert.match(keeps[0].note, /^admitted to the pool at rank 2 of 2; verdict WIN vs its parent/);
  assert.match(keeps[1].note, /^not admitted: identical to sibling c0/);
  assert.match(keeps[2].note, /^not admitted: identical to a genome already in the pool/);
  assert.match(keeps[3].note, /^not admitted: composite 0\.6000 is below the pool's cutoff 0\.7000 \(2 slots\); verdict WIN vs its parent/);
  assert.match(keeps[4].note, /verdict LOSS vs its parent/);
});

// loop.js decides whether an interrupted sibling is re-usable by these prefixes; a settled verdict must
// never be mistaken for a terminal failure.
test("no strategy note collides with the driver's terminal-failure prefixes", () => {
  const notes = [
    ...greedy.integrateRound(ctx(), [scored("c", 0.4, -0.1)]).keeps,
    ...branching.integrateRound(ctx(), [scored("a", 0.4), scored("b", 0.6)]).keeps,
    ...population.integrateRound(ctx({ strategyOpts: { pool: 1 }, state: { pool: [{ hash: "p", composite: 1 }] } }), [scored("c", 0.4, -0.1)]).keeps,
  ].map((k) => k.note);
  for (const n of notes) assert.doesNotMatch(n, /^(no change|mutate failed:|structural check failed|eval incomplete)/);
});

test("population: a restored child's hint follows its restored parents, not the re-rolled plan", () => {
  const at = (refHashes) => population.candidateHint({ index: 1, total: 3, round: 7, refHashes });
  assert.match(at(["p2"]), /child 2 of 3 for generation 7 — a CROSSOVER/);
  assert.match(at([]), /child 2 of 3 for generation 7 — a change to ONE parent/);
  assert.doesNotMatch(at([]), /MERGE/);
  // planRound uses the same function, so a fresh and a restored candidate read identically
  const plan = population.planRound(ctx({ round: 7, strategyOpts: { children: 3, crossoverRate: 1 }, state: { pool: [{ hash: "a", composite: 1 }, { hash: "b", composite: 0 }] } }));
  assert.equal(plan.candidates[1].briefingHint, at(plan.candidates[1].refHashes));
});
