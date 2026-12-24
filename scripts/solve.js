// The one-time SOLVE phase: before any mutation round, the MUTATOR model solves the train tasks
// itself — bare task, `control` condition (no ./skill/ copy), one replicate — graded by the SAME
// graders that score the eval model. The retained, thinking-preserving transcripts become standing
// "expert demonstration" evidence in every mutation briefing: the mutator distills the method it
// demonstrated into the skill, instead of guessing strategy from pass/fail aggregates.
//
// Deliberately NOT routed through evaluator.js ensureEvaluated:
//   - solve work must never write evaluations/cells rows (zero pollution of run metrics — score.js
//     and every dashboard roll-up are evaluation-row based);
//   - the artifacts (stream.jsonl incl. thinking) must be RETAINED, not pruned — every mutate stages
//     read-only copies of them into its container (mutate.js) for the agent to Read on demand;
//   - retries are per TASK, which evaluate()'s `skip` expresses directly.
//
// Retry/abort contract (user-decided): a task below perfect (SOLVED_AT) is retried while attempts
// remain (`solveAttempts` total passes, attempt 0 included; solved tasks are skipped). After
// exhaustion, if ANY task's best score is still below `solveMinScore` the run must ABORT — the
// mutator model is not capable enough on this suite to produce demonstrations worth distilling.
// Only the model's own work counts as an attempt: a cell lost to the environment (cells' outcome infra-*)
// is re-run once at the same attempt, and if it is lost again the run stops without a verdict, resumable
// at that attempt — a usage limit is not evidence that the model can't solve the task.
// State lives in the `solutions` table + runs.solve_status, so a resume is a zero-spend no-op once
// complete, and a prior abort re-aborts deterministically unless the knobs were loosened.

import fs from "node:fs";
import path from "node:path";
import { SOLVE_DIR, assertModelPriced } from "./config.js";
import { evaluate } from "./eval/evaluate.js";
import { cellDirName, replicateWidth } from "./eval/cells.js";
import { cellCost } from "./eval/cost.js";
import { buildSolveEvidence } from "./eval/excerpt.js";
import { genomeDir } from "./genome.js";
import { buildAgentVersion, solveIdentity, sha256, stableJson } from "./identity.js";

// "Solved — stop retrying" threshold (a float-safe 1.0). Distinct from solveMinScore, which is the
// abort floor: a task between the two consumes its retries but does not abort the run.
export const SOLVED_AT = 0.999;

const f2 = (x) => (x == null ? "n/a" : Number(x).toFixed(2));

// Best score per task from the persisted rows (markBestSolutions keeps `best` flags fresh, but this
// derives from ALL rows so it is correct even before the first markBestSolutions of a resume).
function bestByTask(rows) {
  const out = new Map();
  for (const r of rows) {
    const cur = out.get(r.task);
    if (!cur || (r.score ?? -1) > (cur.score ?? -1)) out.set(r.task, r);
  }
  return out;
}

// Run (or resume) the solve phase for a run. Returns { ok: true, byTask } or
// { ok: false, message, byTask } — the caller aborts the run on !ok (outage: true = not the model's
// failure; relaunching continues where it stopped).
export async function ensureSolved({ db, cfg, launcher, runId, seedHash, suite, mutatorModel, concurrency, maxTurns, solveAttempts, solveMinScore }) {
  assertModelPriced(cfg, mutatorModel);
  if (!(Number.isInteger(Number(concurrency)) && Number(concurrency) >= 1)) throw new TypeError("solve concurrency must be an integer >= 1");
  const tasks = suite.tasks.map((t) => t.id);
  const width = replicateWidth(1);

  const summarize = (rows) => {
    const best = bestByTask(rows);
    const byTask = {};
    for (const t of tasks) {
      const b = best.get(t);
      byTask[t] = { best: b?.score ?? null, attempts: rows.filter((r) => r.task === t).length, transcriptPath: b?.transcript_path ?? null };
    }
    return byTask;
  };

  let rows = db.solutionsFor(runId);
  const run = db.runById(runId);
  const expectedIdentity = solveIdentity({
    suiteHash: suite.contentHash,
    mutatorModel,
    maxTurns,
    solveAttempts,
    buildTimeoutMs: cfg.buildTimeoutMs,
    buildHeartbeatMs: cfg.buildHeartbeatMs,
    sandbox: cfg.sandbox,
    omnigent: cfg.omnigent,
    pricingHash: sha256(stableJson(cfg.pricing)),
  });
  const storedIdentity = db.solveIdentity(runId);
  if ((storedIdentity && storedIdentity !== expectedIdentity) || (!storedIdentity && rows.length)) {
    throw new Error(
      `solve cache identity changed for run ${runId}; refusing to reuse demonstrations produced by a different ` +
      `suite/model/evaluator contract. Start a fresh run (or use --run-nonce).`
    );
  }
  if (!storedIdentity) db.setSolveIdentity(runId, expectedIdentity);
  const solved = (best, t) => (best.get(t)?.score ?? -1) >= SOLVED_AT;

  // Resume fast-path: already settled 'complete' (or every task is at full score) → zero spend.
  if (run?.solve_status === "complete" || (rows.length && tasks.every((t) => solved(bestByTask(rows), t)))) {
    if (run?.solve_status !== "complete") db.setSolveStatus(runId, "complete");
    console.log(`\nsolve phase: already complete — ${tasks.length} task(s) solved by ${mutatorModel} (cached demonstrations)`);
    return { ok: true, byTask: summarize(rows) };
  }

  db.setSolveStatus(runId, "running");

  for (let k = 0; k < solveAttempts; k++) {
    const best = bestByTask(rows);
    const tried = new Set(rows.filter((r) => r.attempt === k).map((r) => r.task)); // resume: this pass got part-way
    const unsolved = tasks.filter((t) => !solved(best, t) && !tried.has(t));
    if (!unsolved.length) continue;
    console.log(`\nsolve phase (mutator ${mutatorModel}, attempt ${k + 1}/${solveAttempts}): solving ${unsolved.length} train task(s) bare (no skill)…`);

    const workDir = path.join(SOLVE_DIR, runId, `attempt-${k}`);
    fs.mkdirSync(workDir, { recursive: true });
    const run1 = async (todo) => (await evaluate(genomeDir(seedHash), suite.dir, {
      agentVersion: buildAgentVersion(),
      model: mutatorModel,
      replicates: 1,
      conditions: ["control"],
      concurrency,
      maxTurns,
      workDir,
      launcher,
      skip: tasks.filter((t) => !todo.includes(t)).map((t) => ({ condition: "control", task: t, replicate: 0 })),
    })).cells;
    let cells = await run1(unsolved);
    const lost = cells.filter((c) => c.status !== "complete");
    if (lost.length) {
      console.log(`  ⚠ ${lost.length} task(s) lost to the environment (${lost[0].outcome}) — re-running them at the same attempt`);
      cells = [...cells.filter((c) => c.status === "complete"), ...(await run1(lost.map((c) => c.task)))];
    }

    for (const c of cells) {
      if (c.status !== "complete") continue;
      const cellDir = path.join(workDir, "cells", cellDirName({ model: mutatorModel, condition: "control", task: c.task, replicate: 0 }, width));
      const score = c.total ? c.score_sum / c.total : 0;
      let evidence = null;
      try { evidence = buildSolveEvidence({ cellDir, promptFile: path.join(workDir, "prompts", c.task, "control.md") }); } catch {}
      db.saveSolution(runId, {
        task: c.task,
        attempt: k,
        score,
        scoreSum: c.score_sum,
        total: c.total,
        cost: cellCost({ ...c, model: mutatorModel }, cfg),
        steps: c.steps,
        status: c.status,
        evidence,
        transcriptPath: path.join(cellDir, "stream.jsonl"),
        cellDir,
        tests: c.tests,
      });
      const retry = score < SOLVED_AT && k + 1 < solveAttempts;
      console.log(`  task ${c.task}: ${f2(score)}${c.outcome !== "ok" ? ` (${c.outcome})` : ""}${retry ? " (will retry)" : ""}`);
    }
    db.markBestSolutions(runId);
    rows = db.solutionsFor(runId);
    const stuck = cells.filter((c) => c.status !== "complete");
    if (stuck.length) {
      return {
        ok: false, outage: true, byTask: summarize(rows),
        message: `solve phase STOPPED — ${stuck.length} task(s) could not be run at all, twice: ${stuck.map((c) => `${c.task} (${c.outcome})`).join(", ")}.\n` +
          `This says nothing about the mutator model. Relaunch the run to continue at attempt ${k + 1}/${solveAttempts}.`,
      };
    }
  }

  const byTask = summarize(rows);
  const failing = tasks.filter((t) => (byTask[t].best ?? 0) < solveMinScore);
  if (failing.length) {
    db.setSolveStatus(runId, "aborted");
    const lines = tasks.map((t) => `  task ${t}: best ${f2(byTask[t].best)} over ${byTask[t].attempts} attempt(s)${(byTask[t].best ?? 0) < solveMinScore ? `  ← below solveMinScore ${solveMinScore}` : ""}`);
    const message =
      `solve phase ABORTED — the mutator model (${mutatorModel}) is not capable enough on this suite: ` +
      `${failing.length}/${tasks.length} task(s) below --solve-min-score ${solveMinScore} after ${solveAttempts} attempt(s).\n` +
      `${lines.join("\n")}\n` +
      `Raise --solve-attempts, lower --solve-min-score, use a stronger --mutator-model, or pass --no-solve.`;
    return { ok: false, message, byTask };
  }

  db.setSolveStatus(runId, "complete");
  const imperfect = tasks.filter((t) => (byTask[t].best ?? 0) < SOLVED_AT);
  console.log(
    `solve phase complete: ${tasks.length - imperfect.length}/${tasks.length} task(s) at full score` +
      (imperfect.length ? ` (${imperfect.map((t) => `${t} ${f2(byTask[t].best)}`).join(", ")} above the ${solveMinScore} floor — demonstrations kept)` : "") +
      ` — transcripts retained under ${path.join(SOLVE_DIR, runId)}`
  );
  return { ok: true, byTask };
}
