// The composite score. Read the SKILL cells of an EVALUATION (the genome's own behavior — control is
// ignored; eval is the raw skill score) and reduce them to one scalar that ranks genomes.
//
// v4: the reducer is a linear FORMULA (formulas.js) — a tree of {metric, coefficient, normalize}
// terms the user assembles in the launch drawer. The default formula (defaultCompositeFrom(cfg.score))
// reproduces today's math exactly:
//
//   composite = eval  −  wCost·(cost / seedCost)  −  wSteps·(steps / seedSteps)
//
// Higher composite = better. `raw` is per-genome means; `ref` is the SEED genome's means (only the
// "seed"-normalized terms consult it). A missing/undefined metric drops out of the sum.
//
// v2 provenance: rows come from db.cellsFor(evalId) (joined to the evaluation's model) instead of
// skill-eval's cellMetrics; cellCost/cellMeanScore come from ./eval/cost.js. No per-cell model filter
// is needed — an evaluation is single-model and resume keys on the model, so every cell already shares it.

import { cellMeanScore, cellCost } from "./eval/cost.js";
import { evalFormula } from "./formulas.js";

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

// Reduce raw means into the composite scalar via the configured formula. The formula owns the term
// list, the coefficients, and whether each term is seed-normalized — so setting a coefficient to 0
// or dropping a term from the formula drops it from the composite entirely (matching what the
// mutator briefing tells the agent).
export function composite(raw, ref, formula) {
  if (raw.eval == null) return null;
  return evalFormula(formula, raw, ref);
}

// The full score record for a genome evaluation: raw means + the composite.
export function scoreEvaluation(db, cfg, evalId, ref, formula) {
  const raw = rawScores(db, cfg, evalId);
  return { eval: raw.eval, cost: raw.cost, steps: raw.steps, composite: composite(raw, ref, formula), n: raw.n };
}

// PER-TASK means + composite over the evaluation's completed SKILL cells (pipeline §2). Two
// evaluations of the same suite yield task-aligned rows, so the gate can compare PAIRED per-task
// deltas — the task-difficulty component cancels within each pair, and the spread of the deltas is
// an honest estimate of the replicate/rollout noise the gate must clear. Same `ref` semantics as
// scoreEvaluation (the seed's means; only seed-normalized formula terms consult it).
export function perTaskScores(db, cfg, evalId, ref, formula) {
  const rows = db.cellsFor(evalId).filter((r) => r.condition === "skill" && r.status === "complete");
  const byTask = new Map();
  for (const r of rows) (byTask.get(r.task) ?? byTask.set(r.task, []).get(r.task)).push(r);
  const out = [];
  for (const [task, cells] of byTask) {
    const raw = {
      eval: mean(cells.map(cellMeanScore)),
      cost: mean(cells.map((r) => cellCost(r, cfg))),
      steps: mean(cells.map((r) => r.steps)),
    };
    out.push({ task, ...raw, composite: raw.eval == null ? null : evalFormula(formula, raw, ref), n: cells.length });
  }
  return out.sort((a, b) => a.task.localeCompare(b.task));
}
