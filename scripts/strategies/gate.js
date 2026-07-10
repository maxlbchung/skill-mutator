// The KEEP/REJECT gate shared by greedy / branching (pipeline §2: paired-delta gating
// with a noise-calibrated threshold — flipped LENIENT, July 2026). Eval scores are noisy samples,
// not measurements, so the driver (loop.js) hands each result PAIRED per-task composite deltas
// (candidate − incumbent on the SAME task under the SAME model; task difficulty cancels) and the
// gate keeps a candidate unless it is DECISIVELY worse:
//
//   threshold = minImprovement − gateZ · SE(paired deltas)
//
// i.e. a statistical tie is kept — only a candidate more than gateZ standard errors BELOW the
// hand-set floor is rejected. (The original strict gate required clearing max(minImprovement,
// gateZ·SE); that ratchet never drifts but starves exploration.) gateZ = 0 (or missing paired
// stats — e.g. a legacy resume against a pre-feature incumbent eval) reproduces the raw-threshold
// gate exactly. The mean paired delta equals the aggregate composite delta (the reduction is
// linear and cells are balanced), so `deltas.composite` remains the gated statistic; pairing only
// contributes the calibrated threshold.
//
// Population doesn't use this gate: its pool truncation has no incumbent to pair against per child.

export function gateDecision(r, ctx) {
  const d = r?.deltas?.composite;
  if (d == null) return { kept: false, threshold: null, note: null };
  const z = Number(ctx.gateZ ?? 0);
  const noise = z > 0 && r?.paired?.se != null ? z * r.paired.se : 0;
  const threshold = ctx.minImprovement - noise;
  const kept = d > threshold;
  // Name the acceptance cause when the NOISE band (not a genuine improvement) is what let the
  // candidate through — the change history should teach the mutator "statistical tie, kept
  // leniently", not "won".
  const note =
    kept && d <= ctx.minImprovement
      ? `within noise: Δcomposite ${d.toFixed(4)} > ${ctx.minImprovement} − ${z}·SE = ${threshold.toFixed(4)} (paired over ${r.paired.n} task${r.paired.n === 1 ? "" : "s"}) — kept as a statistical tie, not a proven win`
      : null;
  return { kept, threshold, note };
}
