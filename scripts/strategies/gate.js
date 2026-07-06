// The KEEP/REJECT gate shared by greedy / branching / crossover (pipeline §2: paired-delta gating
// with a noise-calibrated threshold). Eval scores are noisy samples, not measurements — a strict
// `delta > minImprovement` gate with a hand-set threshold is winner's-curse-by-construction, so the
// driver (loop.js) also hands each result PAIRED per-task composite deltas (candidate − incumbent on
// the SAME task under the SAME model; task difficulty cancels) and the gate requires the mean paired
// delta to clear
//
//   threshold = max(minImprovement, gateZ · SE(paired deltas))
//
// i.e. the hand-set floor OR gateZ standard errors of the observed noise, whichever is larger.
// gateZ = 0 (or missing paired stats — e.g. a legacy resume against a pre-feature incumbent eval)
// reproduces the old raw-threshold gate exactly. The mean paired delta equals the aggregate
// composite delta (the reduction is linear and cells are balanced), so `deltas.composite` remains
// the gated statistic; pairing only contributes the calibrated threshold.
//
// Population doesn't use this gate: its pool truncation has no incumbent to pair against per child.

export function gateDecision(r, ctx) {
  const d = r?.deltas?.composite;
  if (d == null) return { kept: false, threshold: null, note: null };
  const z = Number(ctx.gateZ ?? 0);
  const noise = z > 0 && r?.paired?.se != null ? z * r.paired.se : 0;
  const threshold = Math.max(ctx.minImprovement, noise);
  const kept = d > threshold;
  // Name the rejection cause when the NOISE threshold (not the hand-set floor) is what blocked the
  // keep — the change history should teach the mutator "improved, but within noise", not just "lost".
  const note =
    !kept && d > ctx.minImprovement && noise > ctx.minImprovement
      ? `within noise: Δcomposite ${d.toFixed(4)} ≤ ${z}·SE = ${noise.toFixed(4)} (paired over ${r.paired.n} task${r.paired.n === 1 ? "" : "s"})`
      : null;
  return { kept, threshold, note };
}
