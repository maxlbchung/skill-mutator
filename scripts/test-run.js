// The on-demand test runner: evaluate a finished run's CHAMPION LINEAGE — every genome that was the
// champion at some round, from the seed (round 0) to the current champion (championLineage) — on a
// user-chosen test suite, giving the full test curve across rounds, not just the endpoint. Rounds that
// produced no new best introduce no new genome, so the distinct champions are exactly the per-round test
// subjects. The mutation loop never touches the test suite — testing happens only when you ask (the
// dashboard's "Run test" button, or this CLI), so the test measurement can't steer the search and its
// spend is a deliberate, separate act. Each lineage point APPENDS one row to the run's test timeline
// (db.test_runs). INCREMENTAL: points that already have a complete measurement on this suite, AS IT IS
// NOW (same eval fingerprint: suite files, evaluator, agent, limits), at this replicate count are
// skipped, so re-testing after more mutation rounds computes only the new
// champions; a different --replicates deliberately re-measures the whole lineage (evaluations are
// content-addressed per replicate count, so same-count re-asks never re-spend). Refuses while the run
// is still mutating — testing and mutating never run in parallel.
//
//   node run.mjs --test-run <runId> --suite <name|path> [--real] [--keep] [--replicates N]
//        [--tests N] [--sandbox none|omnigent] [--concurrency N] [--max-turns N]
//
// (via run.mjs so the env seams — data dir, build/mutator agents — are wired identically to the loop.)
// Everything not given on the CLI comes from the run row / its launch spec: models, replicates,
// formula, sandbox — so the test scores are computed on exactly the footing the run optimized on,
// including cost/steps normalization to the SEED's TRAIN means (read from the cached seed eval).
// --replicates overrides the TEST's replicate count only (a cheap 2-rep sanity test vs a 10-rep final
// measurement); the seed-train normalization refs always come from the run's own replicate count.
// --tests N caps how many NEW lineage points this session measures (default: all remaining). The cap is
// persisted as runs.tests_target and RE-READ between points — the same control seam as the loop's
// rounds_target — so the dashboard's live test bar (± / stop) lands at a point boundary.

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DB_PATH } from "./config.js";
import { openDb, WORK_LEASE_NAME, WORK_LEASE_TTL_MS } from "./db.js";
import { championLineage } from "./champion.js";
import { makeLauncher } from "./sandbox/index.js";
import { makeEvaluator } from "./evaluator.js";
import { reapOrphans, startReapWatchdog } from "./reap.js";
import { jobGuardExe } from "./sandbox/jobguard.js";
import { genomeDir } from "./genome.js";
import { rawScores } from "./score.js";
import { defaultCompositeFrom, proseFor } from "./formulas.js";
import { resolveSuite, seedRefs } from "./loop.js";

const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));

export async function runTest() {
  const cfg = loadConfig();
  const runId = arg("--test-run");
  const suiteArg = arg("--suite");
  if (!runId || !suiteArg) {
    console.error("Usage: node run.mjs --test-run <runId> --suite <name|path> [--real] [--keep] [--tests N] [--sandbox none|omnigent] [--concurrency N] [--max-turns N] [--build-timeout-ms N] [--build-heartbeat-ms N]");
    process.exit(1);
  }

  const db = openDb(DB_PATH);
  const run = db.runById(runId);
  if (!run) { console.error(`no such run: ${runId}`); process.exit(1); }
  // Serialized with mutation by design ("no parallel testing and building"): the loop marks the run
  // 'running' for its whole life, so this is the same single-writer discipline the DB already assumes.
  const leaseOwner = `${process.pid}:test:${Date.now()}`;
  if (!db.acquireLease(WORK_LEASE_NAME, { owner: leaseOwner, pid: process.pid, runId, kind: "test", ttlMs: WORK_LEASE_TTL_MS })) {
    const held = db.activeLease(WORK_LEASE_NAME, WORK_LEASE_TTL_MS);
    console.error(`another worker is active in this data store${held?.run_id ? ` (run ${held.run_id})` : ""} — testing and mutating never run in parallel.`);
    db.close();
    process.exit(1);
  }
  const leaseTimer = setInterval(() => { try { db.heartbeatLease(WORK_LEASE_NAME, leaseOwner); } catch {} }, 5000);
  leaseTimer.unref?.();
  let leaseReleased = false;
  const releaseWorkLease = () => {
    if (leaseReleased) return;
    leaseReleased = true;
    clearInterval(leaseTimer);
    try { db.releaseLease(WORK_LEASE_NAME, leaseOwner); } catch {}
  };
  process.once("exit", releaseWorkLease);

  const models = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  if (!models.length) { console.error("run has no eval models recorded"); process.exit(1); }
  // The TEST's replicate count — overridable per test run; the run's own count is only the default.
  const replicates = Number(arg("--replicates", run.replicates));
  if (!(Number.isInteger(replicates) && replicates >= 1)) { console.error("--replicates must be an integer ≥ 1"); process.exit(1); }
  // How many NEW lineage points this session may measure (null = all remaining; clamped below).
  const testsArg = arg("--tests");
  const testsWanted = testsArg == null ? null : Math.floor(Number(testsArg));
  if (testsArg != null && !(Number.isInteger(testsWanted) && testsWanted >= 1)) { console.error("--tests must be an integer ≥ 1"); process.exit(1); }
  let spec = {};
  try { spec = JSON.parse(run.launch_json ?? "{}"); } catch {}
  const sandboxMode = arg("--sandbox", spec.sandbox ?? cfg.sandbox);
  const concurrency = Number(arg("--concurrency", spec.concurrency ?? cfg.concurrency));
  const maxTurns = Number(arg("--max-turns", spec.maxTurns ?? cfg.maxTurns));
  const buildTimeoutMs = Number(arg("--build-timeout-ms", spec.buildTimeoutMs ?? cfg.buildTimeoutMs));
  const buildHeartbeatMs = Number(arg("--build-heartbeat-ms", spec.buildHeartbeatMs ?? cfg.buildHeartbeatMs));
  const keep = process.argv.includes("--keep");
  for (const [name, value] of [["concurrency", concurrency], ["maxTurns", maxTurns]]) {
    if (!(Number.isInteger(value) && value >= 1)) { console.error(`--${name === "maxTurns" ? "max-turns" : name} must be an integer >= 1`); process.exit(1); }
  }
  for (const [name, value] of [["build-timeout-ms", buildTimeoutMs], ["build-heartbeat-ms", buildHeartbeatMs]]) {
    if (!(Number.isFinite(value) && value > 0)) { console.error(`--${name} must be a finite number > 0`); process.exit(1); }
  }

  for (const m of models) assertModelPriced(cfg, m);
  const runtimeCfg = { ...cfg, sandbox: sandboxMode, buildTimeoutMs, buildHeartbeatMs };
  const launcher = makeLauncher(runtimeCfg);
  // Leak containment (see loop.js): job-object guards on every spawn are the primary defense;
  // one start sweep clears pre-existing leaks; the polling watchdog only when guards are unavailable.
  reapOrphans();
  if (!jobGuardExe()) startReapWatchdog();
  const suite = resolveSuite(cfg, suiteArg);
  const suiteId = suite.suiteId ?? suiteArg;
  if (suite.split !== "test") { console.error(`test suite must declare split: test (got ${JSON.stringify(suite.split)})`); process.exit(1); }

  // The run's value function — persisted v4 formula, else the legacy composite from its weights.
  let formula = null;
  try { if (run.formula_json) formula = JSON.parse(run.formula_json); } catch {}
  if (!formula || !Array.isArray(formula.terms) || !formula.terms.length) {
    let w = {};
    try { w = JSON.parse(run.weights_json ?? "{}"); } catch {}
    formula = defaultCompositeFrom({ wCost: w.wCost ?? cfg.score.wCost, wSteps: w.wSteps ?? cfg.score.wSteps });
  }

  // The champion lineage: every genome that was the champion at some round, seed first (pool-leader
  // rule on population runs, best validation composite otherwise — championLineage replays
  // championAttempt over each round prefix). The current champion is its last entry.
  const lineage = championLineage(db.attemptsFor(runId));
  if (!lineage.length) { console.error("this run has no champion yet (no accepted round with a genome)"); process.exit(1); }

  const { scoreAcrossModels, fingerprintFor } = makeEvaluator({ db, cfg: runtimeCfg, launcher, models, replicates, concurrency, maxTurns, keep, formula });

  // Incremental: skip lineage points already measured on this suite at THIS replicate count (a completed
  // test_runs row; a failed one doesn't count, so a crashed pass resumes here). The row only says that a
  // test once finished. Whether it still measures THIS suite is the evaluation cache's call, on the same
  // fingerprint scoreAcrossModels reuses: after an edit to the suite or the evaluator the old numbers
  // describe something else, and skipping the point would leave a curve that mixes the two.
  const evalFingerprint = fingerprintFor(suite);
  const isCurrent = (genomeHash) => models.every((model) =>
    db.completeEvaluation({ genomeHash, suiteId: suite.suiteId, split: suite.split, model, replicates, evalFingerprint })?.status === "complete");
  const finished = new Set(
    db.testRunsFor(runId)
      .filter((t) => t.suite_id === suiteId && t.status === "complete" && t.genome_hash
        && Number(t.replicates ?? run.replicates) === replicates)
      .map((t) => t.genome_hash)
  );
  const done = new Set([...finished].filter(isCurrent));
  const outdated = lineage.filter((a) => finished.has(a.candidate_hash) && !done.has(a.candidate_hash)).length;
  const todo = lineage.filter((a) => !done.has(a.candidate_hash));

  // The session's point cap: already-measured points + the NEW points --tests asks for (default: all
  // remaining). Persisted so the dashboard's live test bar can read it and adjust it (± / stop); the
  // loop below re-reads it before every point, so every adjustment lands at a point boundary.
  const target = done.size + Math.min(testsWanted ?? todo.length, todo.length);
  db.setTestsTarget(runId, target);

  // Per-model cost/steps refs from the CACHED seed train eval rows (pure DB reads — no re-eval, and no
  // need to re-resolve the train suite, whose original path may have moved). Always the RUN's replicate
  // count and the RUN's recorded cache contract — the normalization reference is the run's own seed
  // measurement, whatever this test uses. Missing refs are an error, before any test spend: a stand-in
  // of 1 would put these composites on a different scale from every other number of the run.
  let trainFingerprint;
  try { trainFingerprint = JSON.parse(run.suite_fingerprints ?? "{}")[run.suite] ?? undefined; } catch {}
  const seedRaw = {};
  for (const m of models) {
    const ev = run.seed_hash ? db.evaluationFor({ genomeHash: run.seed_hash, model: m, replicates: run.replicates, suiteId: run.suite, evalFingerprint: trainFingerprint }) : null;
    if (ev && ev.status !== "running") seedRaw[m] = rawScores(db, cfg, ev.id);
  }
  let refByModel;
  try { refByModel = seedRefs(seedRaw, models, formula, `the training suite (${run.suite})`); } catch (e) {
    console.error(`cannot test run ${runId}: ${e.message}. The run's own seed evaluation is missing from this data store; resume the run once to re-measure it.`);
    releaseWorkLease();
    db.close();
    process.exit(1);
  }

  const last = lineage[lineage.length - 1];
  console.log(`test run — run ${runId}  lineage: ${lineage.length} champion(s), seed → round ${last.round} (${last.candidate_hash.slice(0, 12)})  ·  ${lineage.length - todo.length} already measured, ${todo.length} to test${outdated ? ` (${outdated} of them measured before, but on an older version of this suite or evaluator)` : ""}${target - done.size < todo.length ? ` (capped at ${target - done.size} this session)` : ""}`);
  console.log(`suite=${suiteId}  models=${models.join(", ")}  replicates=${replicates}  formula: ${proseFor(formula)}`);
  if (!todo.length) {
    console.log("nothing to do — every champion in the lineage already has a complete, up-to-date test on this suite at this replicate count.");
    releaseWorkLease();
    db.close();
    return;
  }

  let completed = done.size;
  for (let i = 0; i < todo.length; i++) {
    // Re-read the cap each point (the dashboard's test bar ± / stop writes it), same seam as the
    // loop's rounds_target — so a lowered cap stops HERE, after the in-flight point, never mid-eval.
    const cap = db.testsTarget(runId) ?? target;
    if (completed >= cap) {
      console.log(`\ntest cap reached (${completed}/${cap}) — stopping; ${todo.length - i} lineage point(s) left unmeasured (re-run the test to continue)`);
      break;
    }
    const att = todo[i];
    if (!fs.existsSync(genomeDir(att.candidate_hash))) {
      console.error(`  round ${att.round} (${att.candidate_hash.slice(0, 12)}): genome missing from the store — skipped`);
      continue;
    }
    const seq = db.insertTestRun({ runId, suiteId, genomeHash: att.candidate_hash, round: att.round, replicates });
    try {
      const scored = await scoreAcrossModels(att.candidate_hash, suite, refByModel);
      db.finishTestRun(runId, seq, "complete");
      completed++;
      const a = scored.avg;
      console.log(`\ntest #${seq} — round ${att.round} champion (${att.candidate_hash.slice(0, 12)}): ${models.length > 1 ? "AVG " : ""}eval ${f4(a.eval)}  cost ${f4(a.cost)}  steps ${f4(a.steps)}  composite ${f4(a.composite)}`);
      if (models.length > 1) for (const m of models) {
        const x = scored.byModel[m];
        if (x) console.log(`  ${m}: eval ${f4(x.eval)}  cost ${f4(x.cost)}  steps ${f4(x.steps)}  composite ${f4(x.composite)}`);
      }
      const dTrain = att.eval != null && a.eval != null ? a.eval - att.eval : null;
      if (dTrain != null) console.log(`  train eval ${f4(att.eval)} → test eval ${f4(a.eval)}  (gap ${(dTrain >= 0 ? "+" : "") + dTrain.toFixed(4)})`);
    } catch (err) {
      // A failure here is usually systemic (resource exhaustion, an eval below the completeness bar) —
      // stop instead of cascading it across the rest of the lineage. The row stays non-'complete', so
      // the next invocation resumes exactly here.
      db.finishTestRun(runId, seq, "failed");
      console.error(`test #${seq} (round ${att.round}) failed: ${String(err?.message || err)} — stopping; re-run the test to resume the remaining ${todo.length - i - 1} point(s)`);
      process.exitCode = 1;
      break;
    }
  }
  releaseWorkLease();
  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTest();
}
