// The composite score (design §5, unchanged math). Read the SKILL cells of an EVALUATION (the genome's
// own behavior — control is ignored; eval is the raw skill score) and reduce them to one scalar that
// ranks genomes:
//
//   composite = eval  −  wCost·(cost / seedCost)  −  wSteps·(steps / seedSteps)
//
// Eval (mean per-cell score) dominates; COST is the 2nd pressure; STEP COUNT the least. cost/steps are
// normalized to the SEED genome's values, so they are dimensionless (~1 at the seed) and the weights
// (wCost >> wSteps, both small) keep eval in charge. Higher composite = better.
//
// v2: rows come from db.cellsFor(evalId) (joined to the evaluation's model) instead of skill-eval's
// cellMetrics; cellCost/cellMeanScore come from ./eval/cost.js. No per-cell model filter is needed —
// an evaluation is single-model and resume keys on the model, so every cell already shares it.

import { cellMeanScore, cellCost } from "./eval/cost.js";

function mean(a) {
  const f = a.filter((x) => x != null && Number.isFinite(x));
  return f.length ? f.reduce((x, y) => x + y, 0) / f.length : null;
}

// Per-genome means over the evaluation's completed SKILL cells: { eval, cost, steps, n }.
export function rawScores(db, cfg, evalId) {
  const rows = db.cellsFor(evalId).filter((r) => r.condition === "skill" && r.status === "complete");
  return {
    eval: mean(rows.map(cellMeanScore)),
    cost: mean(rows.map((r) => cellCost(r, cfg))),
    steps: mean(rows.map((r) => r.steps)),
    n: rows.length,
  };
}

// The no-skill floor (design v3 §4): per-genome means over the evaluation's completed CONTROL cells
// (the bare agent, no skill copied in). Same shape as rawScores; null when the eval carries no control
// cells (the floor was off). Report-only — never feeds the composite (composite reads rawScores).
export function controlScores(db, cfg, evalId) {
  const rows = db.cellsFor(evalId).filter((r) => r.condition === "control" && r.status === "complete");
  if (!rows.length) return null;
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

// The full score record for a genome evaluation: raw means + the composite.
export function scoreEvaluation(db, cfg, evalId, ref, weights) {
  const raw = rawScores(db, cfg, evalId);
  return { eval: raw.eval, cost: raw.cost, steps: raw.steps, composite: composite(raw, ref, weights), n: raw.n };
}
