// The cached genome evaluator, extracted from loop.js so the mutation loop AND the on-demand test
// runner (test-run.js) drive the exact same path: DB-first cache/resume (completeEvaluation identity),
// live per-cell settling (onCell), excerpt capture before pruning, and per-model scoring reduced to
// the cross-model average. One factory per process — it closes over the run-shaped knobs (db, models,
// replicates, execution limits) so call sites stay as terse as the old loop-local closures.

import fs from "node:fs";
import path from "node:path";
import { EVALS_DIR } from "./config.js";
import { evaluate } from "./eval/evaluate.js";
import { genomeDir } from "./genome.js";
import { scoreEvaluation } from "./score.js";
import { captureExcerpts } from "./eval/excerpt.js";

// Reduce a list of per-model score records to their mean (eval/cost/steps/composite). The composite is
// a linear combination, so the mean of per-model composites == composite of the per-model means.
export function averageScores(list) {
  const f = list.filter(Boolean);
  const avg = (k) => {
    const v = f.map((x) => x?.[k]).filter((x) => x != null && Number.isFinite(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  return { eval: avg("eval"), cost: avg("cost"), steps: avg("steps"), composite: avg("composite"), n: f.length };
}

export function makeEvaluator({ db, cfg, launcher, models, replicates, concurrency, maxTurns, keep = false, formula }) {
  // models[0] is NOT a primary: it only picks the untagged artifacts dir (path hygiene — the model is
  // also encoded in every cell's filename).
  const headlineModel = models[0];

  // The per-cell DB settler — shared by the main evaluate() and the floor top-up.
  const onCellFor = (evalId) => (u) => {
    const cell = { condition: u.condition, task: u.task, replicate: u.replicate };
    if (u.status === "complete") db.ingestCellTests(evalId, cell, { scoreSum: u.scoreSum, total: u.total, tests: u.tests });
    else if (u.metrics) db.writeCellBuild(evalId, cell, u.metrics, u.status);
    else db.setCellStatus(evalId, cell, u.status);
  };

  // Evaluate ONE genome against ONE suite UNDER ONE model, persisting to the DB. Cache-hits a complete
  // evaluation; resumes a 'running' one (re-runs only its not-yet-complete cells). Returns the evalId.
  // `conditions` defaults to skill-only; the loop's no-skill floor adds 'control' at the seed.
  async function ensureEvaluated(hash, s, mdl = headlineModel, conditions = ["skill"]) {
    const identity = { genomeHash: hash, suiteId: s.suiteId, split: s.split, model: mdl, replicates };
    const found = db.completeEvaluation(identity);
    if (found && found.status === "complete") {
      // Cache hit — but a newly-requested condition (the floor turned on over a skill-only seed eval,
      // design v3 §4.2) is missing: top up ONLY those cells (the cached ones never re-run), then reuse.
      const have = new Set(db.cellsFor(found.evalId).map((c) => c.condition));
      const missing = conditions.filter((c) => !have.has(c));
      if (missing.length) {
        const workDir = db.evaluationById(found.evalId).artifacts_dir
          ?? path.join(EVALS_DIR, `${hash.slice(0, 16)}__${s.suiteId ?? s.split ?? "default"}`);
        db.addCells(found.evalId, { model: mdl, replicates, conditions: missing, tasks: s.tasks.map((t) => t.id) });
        await evaluate(genomeDir(hash), s.dir, { model: mdl, replicates, concurrency, maxTurns, conditions: missing, workDir, launcher, onCell: onCellFor(found.evalId), skip: [] });
        db.finishEvaluation(found.evalId);
      }
      return found.evalId;
    }

    const tag = mdl === headlineModel ? "" : `__${mdl.replace(/[^a-z0-9]+/gi, "-")}`;
    const workDir =
      found?.evalId
        ? db.evaluationById(found.evalId).artifacts_dir
        : path.join(EVALS_DIR, `${hash.slice(0, 16)}__${s.suiteId ?? s.split ?? "default"}${tag}`);

    const evalId =
      found?.evalId ??
      db.insertEvaluation({
        genomeHash: hash,
        suiteId: s.suiteId,
        split: s.split,
        model: mdl,
        replicates,
        conditions,
        tasks: s.tasks.map((t) => t.id),
        artifactsDir: workDir,
      });

    // Resume: skip cells already 'complete' (re-run pending + previously-failed). A resumed 'running'
    // eval whose cells predate a newly-requested condition also gains those cells here.
    db.addCells(evalId, { model: mdl, replicates, conditions, tasks: s.tasks.map((t) => t.id) });
    const skip = db
      .cellsFor(evalId)
      .filter((c) => c.status === "complete")
      .map((c) => ({ condition: c.condition, task: c.task, replicate: c.replicate }));

    await evaluate(genomeDir(hash), s.dir, {
      model: mdl,
      replicates,
      concurrency,
      maxTurns,
      conditions,
      workDir,
      launcher,
      onCell: onCellFor(evalId),
      skip,
    });
    db.finishEvaluation(evalId);
    // Excerpt the worst rollout per failing task into the DB (pipeline §1) — must happen HERE,
    // after the cells settle but before the prune below deletes the transcripts they came from.
    try { captureExcerpts(db, evalId, { workDir, model: mdl, replicates }); } catch {}
    if (!keep) {
      // Prune the cell artifacts of this evaluation once it's settled (design open-decision 1: keep
      // for the active run, prune completed). The DB rows survive; --keep retains all for debugging.
      try {
        fs.rmSync(path.join(workDir, "cells"), { recursive: true, force: true });
      } catch {}
    }
    return evalId;
  }

  // Evaluate a genome on EVERY selected model and reduce to per-model scores + their AVERAGE. refByModel
  // normalizes each model's cost/steps to that model's OWN seed (so a cheap model can't dominate cost).
  // With refByModel omitted, cost/steps come back raw (used at round 0 to MEASURE the per-model refs).
  async function scoreAcrossModels(hash, s, refByModel, conditions = ["skill"]) {
    const byModel = {};
    for (const m of models) {
      const evalId = await ensureEvaluated(hash, s, m, conditions);
      // evalId rides along so readers of the per-model record (the briefing's failure evidence) can
      // reach back into the evaluation's tests; averageScores only reads eval/cost/steps/composite.
      byModel[m] = { ...scoreEvaluation(db, cfg, evalId, refByModel?.[m] ?? { cost: 1, steps: 1 }, formula), evalId };
    }
    return { byModel, avg: averageScores(Object.values(byModel)) };
  }

  return { ensureEvaluated, scoreAcrossModels };
}
