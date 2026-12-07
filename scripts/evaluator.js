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
import { reapOrphans } from "./reap.js";
import { evaluationFingerprint, suiteContentHash } from "./identity.js";

// An evaluation that settled with too few completed cells to be a trustworthy measurement (below
// minEvalCompleteness after the automatic retry). Callers decide policy: the loop aborts the run for
// seed/baseline evals and rejects the round for candidate evals; test-run marks the test failed. The
// partial evaluation stays in the store and RESUMES (failed cells re-run) on the next request.
export class EvalIncompleteError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "EvalIncompleteError";
    this.info = info;
  }
}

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

const artifactSlug = (x) => String(x ?? "default").replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "") || "default";

export function evaluationArtifactsDir({ hash, suiteId, split, model, replicates, fingerprint }) {
  return path.join(
    EVALS_DIR,
    `${hash.slice(0, 16)}__${artifactSlug(suiteId ?? split)}__${artifactSlug(model)}__r${replicates}__${fingerprint.slice(0, 16)}`
  );
}

// `concurrency` is a number or a () => number getter: the loop passes a getter so the UI's live
// override (runs.concurrency_override) is re-read before EVERY evaluation — a change applies at the
// next evaluation, never mid-eval. test-run.js keeps passing a plain number.
export function makeEvaluator({ db, cfg, launcher, models, replicates, concurrency, maxTurns, keep = false, formula }) {
  // models[0] is NOT a primary: it only picks the untagged artifacts dir (path hygiene — the model is
  // also encoded in every cell's filename).
  const headlineModel = models[0];
  // Below this completed-cell fraction an evaluation's survivor-mean is garbage (observed: a 5-of-30
  // val eval becoming the seed baseline) → EvalIncompleteError instead of a silently-partial score.
  const minCompleteness = cfg?.minEvalCompleteness ?? 0.9;
  const suiteFingerprints = new Map();
  const fingerprintFor = (s) => {
    const key = path.resolve(s.dir);
    if (!suiteFingerprints.has(key)) {
      suiteFingerprints.set(key, evaluationFingerprint({
        suiteHash: s.contentHash ?? suiteContentHash(s.dir),
        maxTurns,
        buildTimeoutMs: cfg?.buildTimeoutMs,
        buildHeartbeatMs: cfg?.buildHeartbeatMs,
      }));
    }
    return suiteFingerprints.get(key);
  };

  // The per-cell DB settler — shared by the main evaluate() and the floor top-up.
  const onCellFor = (evalId) => (u) => {
    const cell = { condition: u.condition, task: u.task, replicate: u.replicate };
    if (u.status === "complete") db.ingestCellTests(evalId, cell, { scoreSum: u.scoreSum, total: u.total, tests: u.tests });
    else if (u.metrics) db.writeCellBuild(evalId, cell, u.metrics, u.status);
    else db.setCellStatus(evalId, cell, u.status);
  };

  // Run an evaluation's outstanding cells and SETTLE it, with one automatic self-heal pass: if any
  // cells failed (the 2026-07-08 mass-crash was host resource exhaustion), sweep leaked processes
  // (reap.js — cheap battlefield-clearing before spending again; the job-object guards on every
  // spawn are the primary containment) and retry just the failed cells ONCE, so transient
  // mass-crashes and flaky single cells heal in-run instead of poisoning the scores. Warns loudly
  // when the eval still settles 'partial'; REFUSES (EvalIncompleteError) when fewer than
  // minCompleteness of its cells completed — a mean over that few survivors is not a measurement.
  // Returns the finishEvaluation tallies.
  async function runAndSettle(evalId, hash, s, mdl, conditions, workDir) {
    const skipComplete = () =>
      db.cellsFor(evalId)
        .filter((c) => c.status === "complete")
        .map((c) => ({ condition: c.condition, task: c.task, replicate: c.replicate }));
    const effectiveConcurrency = typeof concurrency === "function" ? concurrency() : concurrency;
    if (!(Number.isInteger(Number(effectiveConcurrency)) && Number(effectiveConcurrency) >= 1)) {
      throw new TypeError(`evaluation concurrency must be an integer >= 1 (got ${JSON.stringify(effectiveConcurrency)})`);
    }
    const opts = { model: mdl, replicates, concurrency: Number(effectiveConcurrency), maxTurns, conditions, workDir, launcher, onCell: onCellFor(evalId) };
    // While cells are in flight the eval row must read 'running' — a resumed 'partial' eval is then
    // indistinguishable from a first-run one everywhere (dashboard live state, the openDb repair's
    // "settled evals never have building cells" invariant, crash-resume semantics).
    db.reopenEvaluation(evalId);
    await evaluate(genomeDir(hash), s.dir, { ...opts, skip: skipComplete() });
    let fin = db.finishEvaluation(evalId);
    if (fin.failed > 0) {
      console.log(`  ⚠ ${fin.failed}/${fin.total} cell(s) failed (${s.suiteId ?? s.split ?? "suite"} / ${mdl}) — sweeping orphans and retrying the failed cells once`);
      reapOrphans();
      db.reopenEvaluation(evalId);
      await evaluate(genomeDir(hash), s.dir, { ...opts, skip: skipComplete() });
      fin = db.finishEvaluation(evalId);
    }
    if (fin.failed > 0) {
      console.warn(`  ⚠ evaluation ${evalId} settled PARTIAL: ${fin.complete}/${fin.total} cells complete — its mean covers only the completed cells; the failed cells re-run on the next request`);
      if (fin.total > 0 && fin.complete / fin.total < minCompleteness) {
        throw new EvalIncompleteError(
          `evaluation ${evalId} (${s.suiteId ?? s.split ?? "suite"} / ${mdl}) is too incomplete to score: ` +
            `${fin.complete}/${fin.total} cells complete (< ${Math.round(minCompleteness * 100)}% minimum). ` +
            `Common cause: host resource exhaustion — check the cells' .failed markers (kept on disk for this eval) ` +
            `and the excerpts table. The evaluation is kept and resumes (failed cells re-run) on the next request.`,
          { evalId, ...fin }
        );
      }
    }
    return fin;
  }

  // Evaluate ONE genome against ONE suite UNDER ONE model, persisting to the DB. Cache-hits a complete
  // evaluation; resumes a 'running' or 'partial' one (re-runs only its not-yet-complete cells).
  // Returns the evalId. `conditions` defaults to skill-only; the loop's no-skill floor adds 'control'
  // at the seed.
  async function ensureEvaluated(hash, s, mdl = headlineModel, conditions = ["skill"]) {
    const evalFingerprint = fingerprintFor(s);
    const identity = { genomeHash: hash, suiteId: s.suiteId, split: s.split, model: mdl, replicates, evalFingerprint };
    const found = db.completeEvaluation(identity);
    if (found && found.status === "complete") {
      // Cache hit — but a newly-requested condition (the floor turned on over a skill-only seed eval,
      // design v3 §4.2) is missing: top up ONLY those cells (the cached ones never re-run), then reuse.
      const have = new Set(db.cellsFor(found.evalId).map((c) => c.condition));
      const missing = conditions.filter((c) => !have.has(c));
      if (missing.length) {
        const workDir = db.resolveArtifacts(db.evaluationById(found.evalId).artifacts_dir)
          ?? path.join(EVALS_DIR, `${hash.slice(0, 16)}__${s.suiteId ?? s.split ?? "default"}`);
        db.addCells(found.evalId, { model: mdl, replicates, conditions: missing, tasks: s.tasks.map((t) => t.id) });
        await runAndSettle(found.evalId, hash, s, mdl, missing, workDir);
        if (!keep) {
          try { fs.rmSync(path.join(workDir, "cells"), { recursive: true, force: true }); } catch {}
        }
      }
      return found.evalId;
    }

    const workDir =
      found?.evalId
        ? db.resolveArtifacts(db.evaluationById(found.evalId).artifacts_dir)
        : evaluationArtifactsDir({ hash, suiteId: s.suiteId, split: s.split, model: mdl, replicates, fingerprint: evalFingerprint });

    const evalId =
      found?.evalId ??
      db.insertEvaluation({
        genomeHash: hash,
        suiteId: s.suiteId,
        split: s.split,
        model: mdl,
        replicates,
        evalFingerprint,
        conditions,
        tasks: s.tasks.map((t) => t.id),
        artifactsDir: workDir,
      });

    // Resume: skip cells already 'complete' (re-run pending + previously-failed). A resumed
    // 'running'/'partial' eval whose cells predate a newly-requested condition also gains those
    // cells here. runAndSettle throws EvalIncompleteError below minCompleteness — the excerpts
    // capture and the prune are then skipped on purpose, so the failure's artifacts stay on disk.
    db.addCells(evalId, { model: mdl, replicates, conditions, tasks: s.tasks.map((t) => t.id) });
    // A resumed eval may already own cells of conditions this request didn't ask for (a seed eval
    // seeded with ['skill','control'] re-requested skill-only): re-run THOSE too, or their failed
    // cells never heal and the eval stays 'partial' (and below-minimum) on every future request.
    const runConditions = [...new Set([...conditions, ...db.cellsFor(evalId).map((c) => c.condition ?? "skill")])];
    await runAndSettle(evalId, hash, s, mdl, runConditions, workDir);
    // Capture every skill cell's evidence into the DB (pipeline §1) — must happen HERE,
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

  // fingerprintFor is exposed so the loop can RECORD the fingerprints it will evaluate under (the run
  // row's suite_fingerprints) — the dashboard filters display lookups by them, keeping what renders on
  // a round card in lockstep with what completeEvaluation would actually reuse.
  return { ensureEvaluated, scoreAcrossModels, fingerprintFor };
}
