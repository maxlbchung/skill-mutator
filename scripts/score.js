// The composite score. Read the SKILL cells of a session (the genome's own behavior — control is
// ignored; eval is the raw skill score) and reduce them to one scalar that ranks genomes:
//
//   composite = eval  −  wCost·(cost / seedCost)  −  wSteps·(steps / seedSteps)
//
// Eval (mean per-cell score) dominates; COST is the 2nd pressure; STEP COUNT the least. cost/steps are
// normalized to the SEED genome's values, so they are dimensionless (~1 at the seed) and the weights
// (wCost >> wSteps, both small) keep eval in charge. Higher composite = better.

import { cellMeanScore, cellCost } from "./skill-eval.js";

function mean(a) {
  const f = a.filter((x) => x != null && Number.isFinite(x));
  return f.length ? f.reduce((x, y) => x + y, 0) / f.length : null;
}

// Per-genome means over the session's completed SKILL cells: { eval, cost, steps, n }.
export function rawScores(db, cfg, sessionId, { model = null } = {}) {
  const rows = db
    .cellMetrics(sessionId)
    .filter((r) => r.condition === "skill" && r.status === "complete" && (model == null || r.model === model));
  return {
    eval: mean(rows.map(cellMeanScore)),
    cost: mean(rows.map((r) => cellCost(r, cfg))),
    steps: mean(rows.map((r) => r.steps)),
    n: rows.length,
  };
}

// Combine raw means into the composite, normalizing cost/steps to the seed reference.
export function composite(raw, ref, weights) {
  if (raw.eval == null) return null;
  const c = ref.cost ? (raw.cost ?? 0) / ref.cost : 0;
  const s = ref.steps ? (raw.steps ?? 0) / ref.steps : 0;
  return raw.eval - weights.wCost * c - weights.wSteps * s;
}

// The full score record for a genome session: raw means + the composite.
export function scoreSession(db, cfg, sessionId, ref, weights, opts = {}) {
  const raw = rawScores(db, cfg, sessionId, opts);
  return { eval: raw.eval, cost: raw.cost, steps: raw.steps, composite: composite(raw, ref, weights), n: raw.n };
}
