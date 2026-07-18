// gate.js (pipeline §2, lenient variant): the paired-noise KEEP gate — threshold =
// minImprovement − t(df)·SE, i.e. a statistical tie is KEPT and only a decisive loss is rejected —
// where t(df) is the Student-t quantile for gateZ at the pooled df (paired.df; wider band at low
// df, → gateZ as df grow). paired.df absent → multiplier is gateZ exactly (legacy per-round SE);
// gateZ 0 or paired stats absent → the raw minImprovement gate.
import test from "node:test";
import assert from "node:assert/strict";
import { gateDecision } from "../scripts/strategies/gate.js";

const result = (d, paired = null) => ({ deltas: { composite: d }, paired });

test("gateZ=0 reproduces the raw minImprovement gate", () => {
  const ctx = { minImprovement: 0, gateZ: 0 };
  assert.equal(gateDecision(result(0.01), ctx).kept, true);
  assert.equal(gateDecision(result(0.01, { mean: 0.01, se: 0.5, n: 4 }), ctx).kept, true); // SE ignored
  assert.equal(gateDecision(result(-0.01), ctx).kept, false);
  assert.equal(gateDecision(result(0.0), ctx).kept, false); // strict >
});

test("a within-noise regression is KEPT and the note names it a tie", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(-0.01, { mean: -0.01, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.ok(Math.abs(g.threshold - -0.02) < 1e-12);
  assert.match(g.note, /within noise/);
  assert.match(g.note, /statistical tie/);
  assert.match(g.note, /8 tasks/);
});

test("a within-noise improvement is KEPT but still noted as a tie, not a win", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0.0, { mean: 0.0, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.match(g.note, /statistical tie/);
});

test("a clear improvement passes the gate; note stays null", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0.05, { mean: 0.05, se: 0.01, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.equal(g.note, null);
});

test("a decisive loss (below minImprovement − z·SE) is rejected, no note", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(-0.05, { mean: -0.05, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, false);
  assert.equal(g.note, null);
});

test("the noise band centers on the hand-set minImprovement floor", () => {
  const ctx = { minImprovement: 0.03, gateZ: 1 };
  // threshold = 0.03 − 0.02 = 0.01: kept despite sitting under the raw floor → tie note
  const g = gateDecision(result(0.02, { mean: 0.02, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.match(g.note, /statistical tie/);
  // below the band → rejected
  assert.equal(gateDecision(result(0.005, { mean: 0.005, se: 0.02, n: 8 }), ctx).kept, false);
});

test("pooled df widens the band beyond z·SE at low df and converges back to it", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  // z·SE = 0.02, but at 3 pooled df the t multiplier ≈ 1.197 → threshold ≈ −0.0239: kept
  const low = gateDecision(result(-0.022, { mean: -0.022, se: 0.02, n: 4, df: 3 }), ctx);
  assert.equal(low.kept, true);
  assert.match(low.note, /pooled df/);
  assert.match(low.note, /statistical tie/);
  // the same delta WITHOUT df (legacy z path): threshold −0.02 → rejected
  assert.equal(gateDecision(result(-0.022, { mean: -0.022, se: 0.02, n: 4 }), ctx).kept, false);
  // at huge df the multiplier is z again — threshold back at −0.02
  const big = gateDecision(result(-0.022, { mean: -0.022, se: 0.02, n: 4, df: 1e6 }), ctx);
  assert.ok(Math.abs(big.threshold - -0.02) < 1e-4);
  assert.equal(big.kept, false);
});

test("missing paired stats (legacy resume) falls back to the raw gate; null delta never keeps", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  assert.equal(gateDecision(result(0.01), ctx).kept, true);
  assert.equal(gateDecision(result(-0.01), ctx).kept, false); // no SE → no leniency band
  assert.equal(gateDecision(result(0.01, { mean: 0.01, se: null, n: 1 }), ctx).kept, true);
  assert.equal(gateDecision({ deltas: {} }, ctx).kept, false);
  assert.equal(gateDecision(null, ctx).kept, false);
});
