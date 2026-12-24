// gate.js (pipeline §2): the paired-noise KEEP gate. Three-way verdict around minImprovement with a band
// of t(df)·SE: WIN and TIE are kept, only a LOSS is rejected, and every decision says which it was.
// t(df) is the Student-t quantile for gateZ at paired.df; df absent → the multiplier is gateZ exactly;
// gateZ 0 or paired stats absent → the raw minImprovement gate.
import test from "node:test";
import assert from "node:assert/strict";
import { attemptLabel, compareVerdict, gateDecision } from "../scripts/strategies/gate.js";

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

test("a clear improvement is a WIN and says so", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0.05, { mean: 0.05, se: 0.01, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.equal(g.verdict, "win");
  assert.match(g.note, /^verdict WIN: decisively better than the incumbent/);
  for (const part of [/Δcomposite \+0\.0500/, /SE 0\.0100/, /8 tasks/]) assert.match(g.note, part);
});

test("a decisive loss is rejected, with the numbers", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(-0.05, { mean: -0.05, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, false);
  assert.equal(g.verdict, "loss");
  assert.match(g.note, /^verdict LOSS: decisively worse than the incumbent/);
  assert.match(g.note, /Δcomposite -0\.0500, SE 0\.0200, paired over 8 tasks/);
});

test("a positive delta inside the band is a tie, never a win", () => {
  const g = gateDecision(result(0.015, { mean: 0.015, se: 0.02, n: 8 }), { minImprovement: 0, gateZ: 1 });
  assert.equal(g.kept, true);
  assert.equal(g.verdict, "tie");
});

test("an exact tie is kept when the gate is lenient, even with zero spread", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0, { mean: 0, se: 0, n: 5, df: 4 }), ctx);
  assert.equal(g.kept, true);
  assert.equal(g.verdict, "tie");
  // float residue around zero is still a tie
  assert.equal(gateDecision(result(-1e-17, { mean: -1e-17, se: 0, n: 5, df: 4 }), ctx).kept, true);
  // the band's edge belongs to the tie
  assert.equal(gateDecision(result(-0.02, { mean: -0.02, se: 0.02, n: 8 }), ctx).verdict, "tie");
});

test("the PAIRED mean is gated, not the difference of aggregates", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  // lost cells made the aggregate look +0.08 better; on the tasks both completed it is clearly worse
  const g = gateDecision(result(0.08, { mean: -0.05, se: 0.01, n: 9, df: 8 }), ctx);
  assert.equal(g.kept, false);
  assert.match(g.note, /Δcomposite -0\.0500/);
});

test("the anchor: a tie with a drifted incumbent is rejected when decisively below the best kept skill", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const paired = { mean: -0.01, se: 0.02, n: 10, df: 40 };
  const drifted = { ...result(-0.01, paired), anchor: { mean: -0.06, se: 0.02, n: 10, df: 40, round: 3 } };
  const g = gateDecision(drifted, ctx);
  assert.equal(g.kept, false);
  assert.equal(g.verdict, "loss");
  assert.match(g.note, /decisively worse than the best kept skill so far \(round 3\)/);
  assert.match(g.note, /Against the current incumbent alone it was a tie/);
  // within noise of the best: kept as before
  assert.equal(gateDecision({ ...drifted, anchor: { ...drifted.anchor, mean: -0.015 } }, ctx).kept, true);
  // no band, no anchor: gateZ 0 keeps the raw gate
  assert.equal(gateDecision({ ...drifted, deltas: { composite: 0.01 }, paired: { ...paired, mean: 0.01 } }, { minImprovement: 0, gateZ: 0 }).kept, true);
});

test("compareVerdict: no spread or no z → no verdict", () => {
  assert.equal(compareVerdict({ mean: 0.1, se: null, n: 1 }, { gateZ: 1 }), null);
  assert.equal(compareVerdict({ mean: 0.1, se: 0.01, n: 4 }, { gateZ: 0 }), null);
  assert.equal(compareVerdict(null, { gateZ: 1 }), null);
});

test("attemptLabel: reads the gate's own notes; rows without a verdict keep KEPT/REJECTED", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const note = (d) => `validation Δcomposite x — ${gateDecision(result(d, { mean: d, se: 0.02, n: 8 }), ctx).note}`;
  assert.equal(attemptLabel({ round: 1, accepted: 1, note: note(0.05) }), "WIN");
  assert.equal(attemptLabel({ round: 1, accepted: 1, note: note(0.01) }), "TIE (kept)");
  assert.equal(attemptLabel({ round: 1, accepted: 0, note: note(-0.05) }), "REJECTED");
  assert.equal(attemptLabel({ round: 0, accepted: 1, note: null }), "SEED");
  assert.equal(attemptLabel({ round: 1, accepted: 1, note: null }), "KEPT");
  assert.equal(attemptLabel({ round: 1, accepted: 0, note: "mutate failed: x" }), "REJECTED");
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
