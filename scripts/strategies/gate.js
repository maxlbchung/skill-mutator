// The KEEP/REJECT gate shared by greedy / branching (pipeline §2). Eval scores are noisy samples, not
// measurements, so the driver (loop.js) hands each result the PAIRED per-task composite deltas
// (candidate − incumbent on the SAME task; task difficulty cancels) and the gate reads them as a
// three-way verdict around the hand-set floor:
//
//   band = t(df) · SE
//   WIN    Δ > minImprovement + band    decisively better                      → kept
//   TIE    in between, edges included   indistinguishable from replicate noise → kept
//   LOSS   Δ < minImprovement − band    decisively worse                       → rejected
//
// Ties are kept on purpose (user decision, July 2026: a strict gate starves exploration). A tie is
// still not a win, and every decision writes a note carrying Δ, SE, n and the verdict, so the change
// history never teaches the mutator that a lucky zero-effect edit "worked".
//
// Δ is the paired mean, not the difference of the two aggregates: identical when every cell completed,
// but when cells failed the aggregates cover different tasks and their difference is a composition
// effect. SE and df come from noise.js pooledPaired; t(df) is the Student-t quantile matching gateZ's
// tail probability. gateZ = 0 (or no paired SE) is the raw gate: strictly above minImprovement.
//
// THE ANCHOR. Keeping ties lets a chain of small regressions, each inside the band, walk the incumbent
// downhill. So when the incumbent is no longer the best kept skill, the driver also passes r.anchor:
// the same statistic against that best-so-far skill (cached evals, no spend). A candidate decisively
// below the anchor is rejected however well it compares with the drifted incumbent.
//
// Population doesn't use gateDecision (its pool ranks instead of gating) but notes the same verdict
// against each child's parent via compareVerdict.

import { tMultiplier } from "./noise.js";

// Float slack: a paired mean of exactly equal scores can land at ±1e-17.
const EPS = 1e-12;
const signed = (x) => (x >= 0 ? "+" : "") + x.toFixed(4);
const tasks = (n) => `${n} task${n === 1 ? "" : "s"}`;

// The three-way reading of one paired statistic. null when there is no band to read it against.
export function compareVerdict(paired, { minImprovement = 0, gateZ = 0 } = {}) {
  const z = Number(gateZ ?? 0);
  if (!(z > 0) || paired?.mean == null || paired.se == null) return null;
  const df = paired.df ?? null;
  const mult = df != null ? tMultiplier(z, df) : z;
  const band = mult * paired.se;
  const d = paired.mean;
  const verdict = d > minImprovement + band + EPS ? "win" : d < minImprovement - band - EPS ? "loss" : "tie";
  const floor = minImprovement ? ` around the ${minImprovement} floor` : "";
  const stats = `Δcomposite ${signed(d)}, SE ${paired.se.toFixed(4)}, paired over ${tasks(paired.n)}; noise band ±${band.toFixed(4)}${floor} (${mult.toFixed(2)}·SE${df != null ? `, ${df} pooled df` : ""})`;
  return { verdict, band, threshold: minImprovement - band, stats };
}

export function gateDecision(r, ctx) {
  const d = r?.paired?.mean ?? r?.deltas?.composite;
  if (d == null) return { kept: false, verdict: null, threshold: null, note: null };
  const minImprovement = Number(ctx.minImprovement ?? 0);
  const c = compareVerdict(r.paired, { minImprovement, gateZ: ctx.gateZ });
  if (!c) {
    const kept = d > minImprovement;
    return {
      kept, verdict: kept ? "win" : "loss", threshold: minImprovement,
      note: `verdict ${kept ? "WIN" : "LOSS"}: Δcomposite ${signed(d)} is ${kept ? "above" : "not above"} the ${minImprovement} floor (raw gate, no noise band)`,
    };
  }
  if (c.verdict === "loss") {
    return { kept: false, verdict: "loss", threshold: c.threshold, note: `verdict LOSS: decisively worse than the incumbent — ${c.stats}` };
  }
  const a = compareVerdict(r.anchor, { minImprovement: 0, gateZ: ctx.gateZ });
  if (a?.verdict === "loss") {
    const best = r.anchor.round != null ? `the best kept skill so far (round ${r.anchor.round})` : "the best kept skill so far";
    return {
      kept: false, verdict: "loss", threshold: c.threshold,
      note: `verdict LOSS: decisively worse than ${best} — ${a.stats}. Against the current incumbent alone it was a ${c.verdict} (${signed(d)})`,
    };
  }
  return {
    kept: true, verdict: c.verdict, threshold: c.threshold,
    note: c.verdict === "win"
      ? `verdict WIN: decisively better than the incumbent — ${c.stats}`
      : `verdict TIE: within noise — ${c.stats}. Kept as a statistical tie, not a proven win`,
  };
}

// The label a settled attempt row carries in the briefing and the change history. The verdict lives in
// the note the gate wrote (no column of its own); rows from before verdicts existed fall back to
// KEPT/REJECTED.
export function attemptLabel(a) {
  if (a.round === 0) return "SEED";
  if (!a.accepted) return "REJECTED";
  const v = /\bverdict (WIN|TIE|LOSS)\b/.exec(a.note ?? "")?.[1];
  if (v === "WIN") return "WIN";
  if (v === "TIE") return "TIE (kept)";
  return "KEPT";
}
