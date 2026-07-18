// noise.js (pipeline §2, pooled variant): the gate's noise statistics — robustSigma (1.4826·MAD,
// SD fallback on collapse), tMultiplier (Student-t quantile matching gateZ's tail probability,
// → z as df grow), and pooledPaired (own centered deltas + the run's prior-round residual pool
// → the {mean, n, se, df} gate statistic).
import test from "node:test";
import assert from "node:assert/strict";
import { robustSigma, tMultiplier, pooledPaired } from "../scripts/strategies/noise.js";

const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} !≈ ${b} (±${eps})`);

test("robustSigma: 1.4826·MAD on well-behaved values", () => {
  near(robustSigma([-2, -1, 0, 1, 2]), 1.4826); // MAD = 1
});

test("robustSigma: one blowup task cannot inflate the estimate (unlike the SD)", () => {
  const xs = [0.01, -0.01, 0.02, -0.02, 0, -5]; // −5 = a template-induced blowup
  const sigma = robustSigma(xs);
  assert.ok(sigma < 0.05, `robust σ ${sigma} should ignore the blowup`);
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1));
  assert.ok(sd > 1, `sanity: the plain SD ${sd} IS inflated`);
});

test("robustSigma: MAD collapse (majority-identical deltas) falls back to the sample SD", () => {
  near(robustSigma([0, 0, 0, 0, 1]), Math.sqrt(0.8 / 4), 1e-12); // MAD 0 → SD
  assert.equal(robustSigma([0, 0, 0]), 0); // fully degenerate → 0, disables the band
});

test("robustSigma: under 2 values there is no spread estimate", () => {
  assert.equal(robustSigma([]), null);
  assert.equal(robustSigma([0.5]), null);
  assert.equal(robustSigma(undefined), null);
});

test("tMultiplier: exact closed forms at 1 and 2 df", () => {
  near(tMultiplier(1.5, 1), 4.696, 0.01); // tan(π(Φ(1.5)−½))
  near(tMultiplier(1, 2), 1.321, 0.01);
});

test("tMultiplier: matches t tables at moderate df and converges to z", () => {
  near(tMultiplier(1.5, 8), 1.669, 0.01);
  near(tMultiplier(1, 3), 1.197, 0.01);
  near(tMultiplier(1.5, 1e6), 1.5, 1e-3);
});

test("tMultiplier: strictly widens as df shrink", () => {
  const z = 1.5;
  assert.ok(tMultiplier(z, 1) > tMultiplier(z, 2));
  assert.ok(tMultiplier(z, 2) > tMultiplier(z, 3));
  assert.ok(tMultiplier(z, 3) > tMultiplier(z, 10));
  assert.ok(tMultiplier(z, 10) > tMultiplier(z, 100));
  assert.ok(tMultiplier(z, 100) > z);
});

test("tMultiplier: degenerate inputs fall back to z", () => {
  assert.equal(tMultiplier(1.5, null), 1.5);
  assert.equal(tMultiplier(1.5, undefined), 1.5);
  assert.equal(tMultiplier(1.5, 0), 1.5);
  assert.equal(tMultiplier(1.5, Infinity), 1.5);
  assert.equal(tMultiplier(0, 5), 0);
});

test("pooledPaired: own deltas alone reproduce a centered robust SE with n−1 df", () => {
  const own = { mean: 0, n: 4, ds: [0.1, -0.1, 0.3, -0.3] };
  const p = pooledPaired(own, null);
  assert.equal(p.n, 4);
  assert.equal(p.df, 3);
  near(p.se, (1.4826 * 0.2) / 2, 1e-9); // MAD of |0.1,0.1,0.3,0.3| = 0.2; √n = 2
  assert.equal(p.mean, 0);
});

test("pooledPaired: the prior pool adds df and supplies σ for a single-pair round", () => {
  const prior = { residuals: [-1, 1, -1, 1], df: 4 };
  const single = pooledPaired({ mean: 0.5, n: 1, ds: [0.5] }, prior);
  assert.equal(single.df, 4); // n=1 contributes no df and no (degenerate) residual
  near(single.se, 1.4826, 1e-9); // σ from the pool alone, √1 = 1
  // without a pool, a single pair has no spread estimate at all (the legacy behavior)
  const bare = pooledPaired({ mean: 0.5, n: 1, ds: [0.5] }, null);
  assert.equal(bare.se, null);
  assert.equal(bare.df, null);
});

test("pooledPaired: pooling accumulates df across rounds", () => {
  const prior = { residuals: [0.05, -0.05, 0.02, -0.02, 0.01, -0.01], df: 6 };
  const p = pooledPaired({ mean: 0.2, n: 3, ds: [0.1, 0.2, 0.3] }, prior);
  assert.equal(p.df, 8); // 6 + (3−1)
  assert.equal(p.n, 3); // SE stays over the candidate's OWN pair count
  assert.ok(p.se > 0);
});

test("pooledPaired: nothing to pair → null", () => {
  assert.equal(pooledPaired(null, { residuals: [1, -1], df: 2 }), null);
  assert.equal(pooledPaired(undefined, null), null);
});
