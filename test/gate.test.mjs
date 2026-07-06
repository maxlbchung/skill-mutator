// gate.js (pipeline §2): the paired-noise KEEP gate — threshold = max(minImprovement, gateZ·SE),
// falling back to the raw minImprovement gate when gateZ is 0 or paired stats are absent.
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

test("noise threshold blocks a within-noise improvement and names why", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0.01, { mean: 0.01, se: 0.02, n: 8 }), ctx);
  assert.equal(g.kept, false);
  assert.ok(Math.abs(g.threshold - 0.02) < 1e-12);
  assert.match(g.note, /within noise/);
  assert.match(g.note, /8 tasks/);
});

test("a clear improvement passes the noise gate; note stays null", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  const g = gateDecision(result(0.05, { mean: 0.05, se: 0.01, n: 8 }), ctx);
  assert.equal(g.kept, true);
  assert.equal(g.note, null);
});

test("hand-set minImprovement stays a floor above the noise threshold", () => {
  const ctx = { minImprovement: 0.03, gateZ: 1 };
  const g = gateDecision(result(0.02, { mean: 0.02, se: 0.001, n: 8 }), ctx);
  assert.equal(g.kept, false); // clears noise (0.001) but not the floor (0.03)
  assert.equal(g.note, null); // the floor, not noise, blocked it — no misleading noise note
});

test("missing paired stats (legacy resume) falls back to the raw gate; null delta never keeps", () => {
  const ctx = { minImprovement: 0, gateZ: 1 };
  assert.equal(gateDecision(result(0.01), ctx).kept, true);
  assert.equal(gateDecision(result(0.01, { mean: 0.01, se: null, n: 1 }), ctx).kept, true);
  assert.equal(gateDecision({ deltas: {} }, ctx).kept, false);
  assert.equal(gateDecision(null, ctx).kept, false);
});
