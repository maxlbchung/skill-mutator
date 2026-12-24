// noise.js (pipeline §2): the gate's noise statistics — pairedTaskDeltas (one delta per task, models
// averaged), pooledPaired (own sample variance, mixed with the median variance of the run's earlier
// comparisons once there are enough → {mean, n, se, df}), tMultiplier (Student-t quantile matching
// gateZ's tail probability, → z as df grow) and nullEffectSE (the suite's resolution, from replicates).
import test from "node:test";
import assert from "node:assert/strict";
import { MIN_PRIOR_COMPARISONS, nullEffectSE, pairedTaskDeltas, pooledPaired, sampleVariance, tMultiplier } from "../scripts/strategies/noise.js";

const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} !≈ ${b} (±${eps})`);
const own = (ds) => ({ mean: ds.reduce((x, y) => x + y, 0) / ds.length, n: ds.length, ds });

test("sampleVariance: unbiased; undefined under 2 values", () => {
  near(sampleVariance([1, 2, 3, 4]), 5 / 3, 1e-12);
  assert.equal(sampleVariance([0.5]), null);
  assert.equal(sampleVariance([]), null);
  assert.equal(sampleVariance(undefined), null);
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

test("pooledPaired: a candidate alone gets the plain paired SE with n−1 df", () => {
  const p = pooledPaired(own([0.1, -0.1, 0.3, -0.3]), []);
  assert.equal(p.n, 4);
  assert.equal(p.df, 3);
  near(p.se, Math.sqrt((0.2 / 3) / 4), 1e-12);
  assert.deepEqual(pooledPaired(own([0.1, -0.1, 0.3, -0.3]), null), p, "no history = empty history");
});

// The bug this estimator replaced: most tasks are saturated (delta ≈ 0 plus a cost wiggle) and a few
// boundary tasks carry all the movement. A MAD only sees the majority and called this spread ~0.
test("pooledPaired: a few swinging tasks among saturated ones still widen the SE", () => {
  const ds = [0.001, -0.001, 0.002, 0, -0.002, 0.001, 0, -0.4, 0.2, -0.2];
  const p = pooledPaired(own(ds), []);
  assert.ok(p.se > 0.04, `SE ${p.se} must reflect the boundary tasks`);
  assert.ok(Math.abs(p.mean) < p.se, "a −0.04 mean from three swinging tasks is not a decisive loss");
});

test("pooledPaired: earlier comparisons pool only once there are enough of them", () => {
  const ds = [0.1, -0.1, 0.1, -0.1];
  const alone = pooledPaired(own(ds), []);
  const two = Array.from({ length: MIN_PRIOR_COMPARISONS - 1 }, () => ({ variance: 1, df: 3 }));
  assert.deepEqual(pooledPaired(own(ds), two), alone, "a median of one or two is not robust: ignored");

  const three = [...two, { variance: 1, df: 3 }];
  const p = pooledPaired(own(ds), three);
  assert.equal(p.df, 3 + 9);
  assert.equal(p.n, 4, "SE stays over the candidate's OWN task count");
  near(p.se, Math.sqrt(((0.04 / 3) * 3 + 1 * 9) / 12 / 4), 1e-12); // df-weighted mix of own and median
});

test("pooledPaired: one earlier blowup round cannot widen the band", () => {
  const calm = [{ variance: 0.01, df: 9 }, { variance: 0.012, df: 9 }, { variance: 0.011, df: 9 }];
  const ds = [0.1, -0.1, 0.1, -0.1, 0.1, -0.1];
  const before = pooledPaired(own(ds), calm);
  const after = pooledPaired(own(ds), [...calm, { variance: 25, df: 9 }]);
  near(after.se, before.se, 0.002);
});

test("pooledPaired: a single-task comparison borrows its spread from the run, or has none", () => {
  const prior = Array.from({ length: 3 }, () => ({ variance: 0.04, df: 2 }));
  const p = pooledPaired(own([0.5]), prior);
  near(p.se, 0.2, 1e-12);
  assert.equal(p.df, 6);
  const bare = pooledPaired(own([0.5]), []);
  assert.equal(bare.se, null);
  assert.equal(bare.df, null);
});

test("pooledPaired: nothing to pair → null", () => {
  assert.equal(pooledPaired(null, [{ variance: 1, df: 2 }]), null);
  assert.equal(pooledPaired(undefined, null), null);
});

const row = (task, composite, evalScore = composite) => ({ task, eval: evalScore, cost: 1, steps: 2, composite });

test("pairedTaskDeltas: balanced cells reproduce the aggregate difference", () => {
  const cand = { m: [row("a", 0.9), row("b", 0.4)] };
  const base = { m: [row("a", 0.8), row("b", 0.1)] };
  const d = pairedTaskDeltas(cand, base);
  assert.equal(d.n, 2);
  near(d.mean, 0.65 - 0.45, 1e-12);
  near(d.means.eval, 0.2, 1e-12);
  assert.equal(d.means.cost, 0);
});

test("pairedTaskDeltas: a task one side lost is dropped, not counted as a composition effect", () => {
  // identical skills; the candidate's hard task "z" crashed. Its aggregate jumps from 0.5 to 0.9.
  const base = { m: [row("a", 0.9), row("b", 0.9), row("z", -0.3)] };
  const cand = { m: [row("a", 0.9), row("b", 0.9)] };
  const d = pairedTaskDeltas(cand, base);
  assert.equal(d.n, 2);
  assert.equal(d.mean, 0);
});

test("pairedTaskDeltas: one observation per TASK, models averaged first", () => {
  const cand = { m1: [row("a", 1), row("b", 0.5)], m2: [row("a", 0.8), row("b", 0.5)] };
  const base = { m1: [row("a", 0.5), row("b", 0.5)], m2: [row("a", 0.7), row("b", 0.5)] };
  const d = pairedTaskDeltas(cand, base);
  assert.equal(d.n, 2, "two tasks under two models are two observations, not four");
  near(d.ds[0], (0.5 + 0.1) / 2, 1e-12);
  assert.equal(d.ds[1], 0);
});

test("pairedTaskDeltas: no shared scored task → null", () => {
  assert.equal(pairedTaskDeltas({ m: [row("a", 1)] }, { m: [row("b", 1)] }), null);
  assert.equal(pairedTaskDeltas({ m: [row("a", null)] }, { m: [row("a", 1)] }), null);
  assert.equal(pairedTaskDeltas({}, {}), null);
});

test("nullEffectSE: predicts the SE of a zero-effect comparison from replicate spread", () => {
  // two tasks, replicate variances 0.5 and 0 at R=2 → sqrt(2 · (0.25 + 0)) / 2
  const r = nullEffectSE([[[0, 1], [1, 1]]]);
  near(r.se, Math.sqrt(2 * 0.25) / 2, 1e-12);
  assert.equal(r.tasks, 2);
  assert.equal(r.df, 2);
  // a second, equally noisy model averages the noise down by √2
  near(nullEffectSE([[[0, 1], [1, 1]], [[0, 1], [1, 1]]]).se, r.se / Math.SQRT2, 1e-12);
  assert.equal(nullEffectSE([[[0.4], [0.9]]]), null, "one replicate per task shows no noise");
});
