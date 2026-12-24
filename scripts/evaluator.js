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
import { isOutage } from "./eval/scheduler.js";
import { buildAgentVersion, evaluationFingerprint, suiteContentHash, suiteFiles } from "./identity.js";

// An evaluation that did not yield a trustworthy measurement. Callers decide policy: the loop aborts the
// run for seed/baseline evals and rejects the round for candidate evals; test-run marks the test failed.
// The partial evaluation stays in the store and RESUMES (failed cells re-run) on the next request.
//   info.outage   the environment is at fault (API down, usage limit, broken grader, suite or CLI changed
//                 mid-run), so every other candidate would fail the same way. The run should stop and be
//                 relaunched, not spend its remaining rounds rejecting edits nobody measured.
//   info.newRun   the suite or the CLI itself changed. Both are part of the run id, so a relaunch starts a
//                 new run from the seed; it can't continue this one, whose scores belong to the old version.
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

// More of an evaluation's cells than this crashing the grader is taken as the grader's problem, not theirs.
const MAX_GRADER_CRASHES = 0.2;

// Is what completed a measurement of the SKILL? The control cells don't count: at the seed they are half
// the evaluation, and healthy ones hid a skill side at 80%. And every task needs at least one scored cell,
// or the mean silently describes a different, usually easier, suite. Returns null, or what is missing.
export function skillCoverage(cells, minCompleteness) {
  const skill = cells.filter((c) => c.condition === "skill");
  if (!skill.length) return null;
  const done = skill.filter((c) => c.status === "complete");
  const covered = new Set(done.map((c) => c.task));
  const lost = [...new Set(skill.map((c) => c.task))].filter((t) => !covered.has(t));
  if (done.length / skill.length < minCompleteness) return `${done.length}/${skill.length} skill cells complete (< ${Math.round(minCompleteness * 100)}% minimum)`;
  if (lost.length) return `no scored cell at all for task${lost.length > 1 ? "s" : ""} ${lost.join(", ")}`;
  return null;
}

// "3× infra-api: API Error 529 …" per distinct outcome, commonest first.
function outcomeSummary(cells) {
  const n = new Map();
  for (const c of cells) n.set(c.outcome ?? "unknown", (n.get(c.outcome ?? "unknown") ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${v}× ${k}`).join("; ");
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
  const suites = new Map(); // resolved dir → { fingerprint, suiteHash, files, stamp }
  const suiteEntry = (s) => {
    const key = path.resolve(s.dir);
    if (!suites.has(key)) {
      const suiteHash = s.contentHash ?? suiteContentHash(s.dir);
      const files = suiteFiles(s.dir);
      suites.set(key, {
        suiteHash, files, stamp: stampOf(s.dir, files),
        fingerprint: evaluationFingerprint({
          suiteHash,
          maxTurns,
          buildTimeoutMs: cfg?.buildTimeoutMs,
          buildHeartbeatMs: cfg?.buildHeartbeatMs,
          sandbox: cfg?.sandbox,
          omnigent: cfg?.omnigent,
        }),
      });
    }
    return suites.get(key);
  };
  const fingerprintFor = (s) => suiteEntry(s).fingerprint;

  // The fingerprint is taken once, but every evaluation reads the suite from disk again, so a task or
  // grader edited during a run would be scored under the old identity and poison the cache. Sizes and
  // mtimes are the cheap check; content decides. Files ADDED since (a grader's scratch output) are ignored.
  const stampOf = (dir, files) => files.map((f) => { try { const st = fs.statSync(path.join(dir, f)); return `${f}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:gone`; } }).join("\n");
  function suiteChanged(s) {
    const e = suiteEntry(s);
    const stamp = stampOf(s.dir, e.files);
    if (stamp === e.stamp) return false;
    let hash = null;
    try { hash = suiteContentHash(s.dir, e.files); } catch {}
    if (hash !== e.suiteHash) return true;
    e.stamp = stamp;
    return false;
  }
  function assertSuiteUnchanged(s, evalId = null) {
    if (!suiteChanged(s)) return;
    // Cells just measured may mix both versions of the suite: retire the row so nothing reuses it.
    if (evalId) db.retireEvaluation(evalId);
    throw new EvalIncompleteError(`suite ${s.suiteId ?? s.dir} was edited while this process was evaluating against it`, { evalId, outage: true, newRun: true });
  }

  // The per-cell DB settler — shared by the main evaluate() and the floor top-up.
  const onCellFor = (evalId) => (u) => {
    const cell = { condition: u.condition, task: u.task, replicate: u.replicate };
    db.setCellOutcome(evalId, cell, u.outcome ?? null);
    if (u.status === "complete") db.ingestCellTests(evalId, cell, { scoreSum: u.scoreSum, total: u.total, tests: u.tests });
    else if (u.metrics) db.writeCellBuild(evalId, cell, u.metrics, u.status);
    else db.setCellStatus(evalId, cell, u.status);
  };

  // Run an evaluation's outstanding cells and SETTLE it, with one automatic self-heal pass: if any
  // cells failed (the 2026-07-08 mass-crash was host resource exhaustion), sweep leaked processes
  // (reap.js — cheap battlefield-clearing before spending again; the job-object guards on every
  // spawn are the primary containment) and retry just the failed cells ONCE, so transient
  // mass-crashes and flaky single cells heal in-run instead of poisoning the scores. Only cells the
  // environment lost are ever 'failed' (a cell whose agent ran out of turns or hung was graded), so the
  // retry is never a second chance at a bad result. Warns loudly when the eval still settles 'partial';
  // REFUSES (EvalIncompleteError) when what completed is not a measurement (skillCoverage), or when the
  // grader crashed on too many cells to believe it. Returns the finishEvaluation tallies.
  async function runAndSettle(evalId, hash, s, mdl, conditions, workDir) {
    const skipComplete = () =>
      db.cellsFor(evalId)
        .filter((c) => c.status === "complete")
        .map((c) => ({ condition: c.condition, task: c.task, replicate: c.replicate }));
    const effectiveConcurrency = typeof concurrency === "function" ? concurrency() : concurrency;
    if (!(Number.isInteger(Number(effectiveConcurrency)) && Number(effectiveConcurrency) >= 1)) {
      throw new TypeError(`evaluation concurrency must be an integer >= 1 (got ${JSON.stringify(effectiveConcurrency)})`);
    }
    assertSuiteUnchanged(s);
    const opts = { agentVersion: buildAgentVersion(), model: mdl, replicates, concurrency: Number(effectiveConcurrency), maxTurns, conditions, workDir, launcher, onCell: onCellFor(evalId) };
    // While cells are in flight the eval row must read 'running' — a resumed 'partial' eval is then
    // indistinguishable from a first-run one everywhere (dashboard live state, the openDb repair's
    // "settled evals never have building cells" invariant, crash-resume semantics).
    db.reopenEvaluation(evalId);
    await evaluate(genomeDir(hash), s.dir, { ...opts, skip: skipComplete() });
    assertSuiteUnchanged(s, evalId);
    let fin = db.finishEvaluation(evalId);
    const failedCells = () => db.cellsFor(evalId).filter((c) => c.status === "failed");
    // A broken grader, a changed CLI: running the builds again buys the same failure.
    const worthRetrying = (c) => !/^infra-(?:grader|agent-changed)/.test(c.outcome ?? "");
    if (failedCells().some(worthRetrying)) {
      console.log(`  ⚠ ${fin.failed}/${fin.total} cell(s) failed (${s.suiteId ?? s.split ?? "suite"} / ${mdl}) — sweeping orphans and retrying the failed cells once`);
      reapOrphans();
      db.reopenEvaluation(evalId);
      await evaluate(genomeDir(hash), s.dir, { ...opts, skip: skipComplete() });
      assertSuiteUnchanged(s, evalId);
      fin = db.finishEvaluation(evalId);
    }
    const label = `${s.suiteId ?? s.split ?? "suite"} / ${mdl}`;
    const all = db.cellsFor(evalId);
    const crashes = all.filter((c) => /^grader-crash/.test(c.outcome ?? ""));
    if (crashes.length) {
      console.warn(`  ⚠ the grader crashed on ${crashes.length}/${all.length} deliverable(s) (${label}), scored 0: ${outcomeSummary(crashes)}`);
      if (crashes.length / all.length > MAX_GRADER_CRASHES) {
        throw new EvalIncompleteError(
          `evaluation ${evalId} (${label}): the grader crashed on ${crashes.length} of ${all.length} deliverables — that many suggests the grader, not the skill. ` +
            `A grader must score a bad deliverable 0 and exit 3 for its own faults (README, "Anatomy of a suite"). First: ${crashes[0].outcome}`,
          { evalId, ...fin, outage: false }
        );
      }
    }
    if (fin.failed > 0) {
      const failed = failedCells();
      console.warn(`  ⚠ evaluation ${evalId} settled PARTIAL: ${fin.complete}/${fin.total} cells complete (${outcomeSummary(failed)}) — its mean covers only the completed cells; the failed cells re-run on the next request`);
      const missing = skillCoverage(all, minCompleteness);
      if (missing) {
        const lost = failed.filter((c) => c.condition === "skill");
        const outage = lost.filter((c) => isOutage(c.outcome)).length > lost.length / 2;
        throw new EvalIncompleteError(
          `evaluation ${evalId} (${label}) is too incomplete to score: ${missing}. Why: ${outcomeSummary(lost)}. ` +
            (outage ? "" : `Unexplained crashes are usually host resource exhaustion — see stderr.log and eval.log under the cells. `) +
            `The evaluation is kept and resumes (failed cells re-run) on the next request.`,
          { evalId, ...fin, outage, newRun: lost.some((c) => /^infra-agent-changed/.test(c.outcome ?? "")) }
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
    await runAndSettle(evalId, hash, s, mdl, conditions, workDir);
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
