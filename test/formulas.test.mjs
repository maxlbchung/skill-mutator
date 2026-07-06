// The linear formula reducer (design v4 §4): evalFormula math, canonicalize stability across term
// permutations, proseFor / maximizeSentence rendering, defaultCompositeFrom back-compat.
import test from "node:test";
import assert from "node:assert/strict";
import { evalFormula, canonicalize, proseFor, maximizeSentence, defaultCompositeFrom, validate, activeMetrics } from "../scripts/formulas.js";

test("evalFormula sums coefficient·(metric/denom) with seed vs none normalization", () => {
  const f = {
    terms: [
      { metric: "eval",  coefficient:  1.0, normalize: "none" },
      { metric: "cost",  coefficient: -0.1, normalize: "seed" },
      { metric: "steps", coefficient: -0.02, normalize: "seed" },
    ],
  };
  const raw = { eval: 0.9, cost: 0.05, steps: 20 };
  const ref = { cost: 0.05, steps: 10 };
  // 0.9  -  0.1 · (0.05/0.05)  -  0.02 · (20/10)  =  0.9 - 0.1 - 0.04 = 0.76
  assert.ok(Math.abs(evalFormula(f, raw, ref) - 0.76) < 1e-12);
});

test("evalFormula drops null/undefined metrics rather than throwing", () => {
  const f = { terms: [
    { metric: "eval", coefficient: 1, normalize: "none" },
    { metric: "cost", coefficient: -1, normalize: "seed" },
  ]};
  // cost absent from raw → the cost term is 0, not NaN
  assert.equal(evalFormula(f, { eval: 0.5 }, { cost: 1 }), 0.5);
});

test("defaultCompositeFrom reproduces today's composite math byte-for-byte", () => {
  const scoreCfg = { wCost: 0.1, wSteps: 0.02 };
  const f = defaultCompositeFrom(scoreCfg);
  const raw = { eval: 0.75, cost: 0.001, steps: 3 };
  const ref = { cost: 0.001, steps: 3 };
  // Old composite: 0.75 - 0.1·(0.001/0.001) - 0.02·(3/3) = 0.75 - 0.1 - 0.02
  const expected = 0.75 - 0.1 - 0.02;
  assert.ok(Math.abs(evalFormula(f, raw, ref) - expected) < 1e-12);
});

test("canonicalize is order-independent and numerically stable", () => {
  const a = { terms: [
    { metric: "eval",  coefficient: 1,    normalize: "none" },
    { metric: "steps", coefficient: -0.02, normalize: "seed" },
    { metric: "cost",  coefficient: -0.1,  normalize: "seed" },
  ]};
  const b = { terms: [
    { metric: "cost",  coefficient: -0.1,  normalize: "seed" },
    { metric: "eval",  coefficient: 1.0000001, normalize: "none" }, // sub-6-decimal noise
    { metric: "steps", coefficient: -0.02, normalize: "seed" },
  ]};
  assert.equal(canonicalize(a), canonicalize(b));
});

test("canonicalize distinguishes coefficient changes and term drops", () => {
  const a = defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 });
  const b = defaultCompositeFrom({ wCost: 0.2, wSteps: 0.02 });
  assert.notEqual(canonicalize(a), canonicalize(b));
  const pureEval = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] };
  assert.notEqual(canonicalize(a), canonicalize(pureEval));
});

test("activeMetrics returns only referenced metrics", () => {
  const f = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] };
  const m = activeMetrics(f);
  assert.ok(m.has("eval"));
  assert.ok(!m.has("cost"));
  assert.ok(!m.has("steps"));
});

test("proseFor renders the default composite in the today-style shape", () => {
  const f = defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 });
  const s = proseFor(f);
  assert.match(s, /eval/);
  assert.match(s, /−\s*0\.10·\(cost \/ seed cost\)/);
  assert.match(s, /−\s*0\.02·\(steps \/ seed steps\)/);
});

test("maximizeSentence names dropped metrics under a pure-eval formula", () => {
  const f = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] };
  const s = maximizeSentence(f);
  assert.match(s, /Maximize eval\./);
  assert.match(s, /cost and steps do not count/);
});

test("validate rejects malformed formulas and accepts good ones", () => {
  assert.equal(validate(null).ok, false);
  assert.equal(validate({}).ok, false);
  assert.equal(validate({ terms: [] }).ok, false);
  assert.equal(validate({ terms: [{ metric: "wat", coefficient: 1, normalize: "none" }] }).ok, false);
  assert.equal(validate({ terms: [{ metric: "eval", coefficient: 1, normalize: "wat" }] }).ok, false);
  assert.equal(validate({ terms: [{ metric: "eval", coefficient: 0, normalize: "none" }] }).ok, false);
  assert.equal(validate({ terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] }).ok, true);
});
