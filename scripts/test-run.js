// The on-demand test runner: evaluate a finished run's CURRENT champion on a user-chosen test suite.
// The mutation loop never touches the test suite — testing happens only when you ask (the dashboard's
// "Run test" button, or this CLI), so the test measurement can't steer the search and its spend is a
// deliberate, separate act. Each invocation APPENDS one row to the run's test timeline (db.test_runs):
// re-testing after more mutation rounds adds a new entry for the new champion; re-testing the same
// champion on the same suite cache-hits the evaluation (no double spend) and still appends, recording
// that you asked. Refuses while the run is still mutating — testing and mutating never run in parallel.
//
//   node run.mjs --test-run <runId> --suite <name|path> [--real] [--keep] [--replicates N]
//        [--sandbox none|omnigent] [--concurrency N] [--max-turns N]
//
// (via run.mjs so the env seams — data dir, build/mutator agents — are wired identically to the loop.)
// Everything not given on the CLI comes from the run row / its launch spec: models, replicates,
// formula, sandbox — so the test scores are computed on exactly the footing the run optimized on,
// including cost/steps normalization to the SEED's TRAIN means (read from the cached seed eval).
// --replicates overrides the TEST's replicate count only (a cheap 2-rep sanity test vs a 10-rep final
// measurement); the seed-train normalization refs always come from the run's own replicate count.

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DB_PATH } from "./config.js";
import { openDb } from "./db.js";
import { championAttempt } from "./champion.js";
import { makeLauncher } from "./sandbox/index.js";
import { makeEvaluator } from "./evaluator.js";
import { reapOrphans, startReapWatchdog } from "./reap.js";
import { jobGuardExe } from "./sandbox/jobguard.js";
import { genomeDir } from "./genome.js";
import { rawScores } from "./score.js";
import { defaultCompositeFrom, proseFor } from "./formulas.js";
import { resolveSuite } from "./loop.js";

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
    console.error("Usage: node run.mjs --test-run <runId> --suite <name|path> [--real] [--keep] [--sandbox none|omnigent] [--concurrency N] [--max-turns N]");
    process.exit(1);
  }

  const db = openDb(DB_PATH);
  const run = db.runById(runId);
  if (!run) { console.error(`no such run: ${runId}`); process.exit(1); }
  // Serialized with mutation by design ("no parallel testing and building"): the loop marks the run
  // 'running' for its whole life, so this is the same single-writer discipline the DB already assumes.
  if (run.status === "running") {
    console.error("this run is still mutating — testing and mutating never run in parallel; stop the loop (or let it finish) first.");
    process.exit(1);
  }

  const models = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  if (!models.length) { console.error("run has no eval models recorded"); process.exit(1); }
  // The TEST's replicate count — overridable per test run; the run's own count is only the default.
  const replicates = Number(arg("--replicates", run.replicates));
  if (!(Number.isInteger(replicates) && replicates >= 1)) { console.error("--replicates must be an integer ≥ 1"); process.exit(1); }
  let spec = {};
  try { spec = JSON.parse(run.launch_json ?? "{}"); } catch {}
  const sandboxMode = arg("--sandbox", spec.sandbox ?? cfg.sandbox);
  const concurrency = Number(arg("--concurrency", spec.concurrency ?? cfg.concurrency));
  const maxTurns = Number(arg("--max-turns", spec.maxTurns ?? cfg.maxTurns));
  const keep = process.argv.includes("--keep");

  for (const m of models) assertModelPriced(cfg, m);
  const launcher = makeLauncher({ ...cfg, sandbox: sandboxMode });
  // Leak containment (see loop.js): job-object guards on every spawn are the primary defense;
  // one start sweep clears pre-existing leaks; the polling watchdog only when guards are unavailable.
  reapOrphans();
  if (!jobGuardExe()) startReapWatchdog();
  const suite = resolveSuite(cfg, suiteArg);
  const suiteId = suite.suiteId ?? suiteArg;

  // The run's value function — persisted v4 formula, else the legacy composite from its weights.
  let formula = null;
  try { if (run.formula_json) formula = JSON.parse(run.formula_json); } catch {}
  if (!formula || !Array.isArray(formula.terms) || !formula.terms.length) {
    let w = {};
    try { w = JSON.parse(run.weights_json ?? "{}"); } catch {}
    formula = defaultCompositeFrom({ wCost: w.wCost ?? cfg.score.wCost, wSteps: w.wSteps ?? cfg.score.wSteps });
  }

  // The champion: pool leader on population runs, last accepted otherwise (championAttempt has the
  // rule) — the test must measure the genome the run actually reports as its winner.
  const champ = championAttempt(db.attemptsFor(runId));
  if (!champ) { console.error("this run has no champion yet (no accepted round with a genome)"); process.exit(1); }
  if (!fs.existsSync(genomeDir(champ.candidate_hash))) {
    console.error(`champion genome missing from the store: ${genomeDir(champ.candidate_hash)}`);
    process.exit(1);
  }

  // Per-model cost/steps refs from the CACHED seed train eval rows (pure DB reads — no re-eval, and no
  // need to re-resolve the train suite, whose original path may have moved). Always the RUN's replicate
  // count — the normalization reference is the run's own seed measurement, whatever this test uses.
  const refByModel = {};
  for (const m of models) {
    const ev = run.seed_hash ? db.evaluationFor({ genomeHash: run.seed_hash, model: m, replicates: run.replicates, suiteId: run.suite }) : null;
    const raw = ev ? rawScores(db, cfg, ev.id) : null;
    refByModel[m] = { cost: raw?.cost ?? 1, steps: raw?.steps ?? 1 };
  }

  const { scoreAcrossModels } = makeEvaluator({ db, cfg, launcher, models, replicates, concurrency, maxTurns, keep, formula });

  console.log(`test run — run ${runId}  champion round ${champ.round} (${champ.candidate_hash.slice(0, 12)})`);
  console.log(`suite=${suiteId}  models=${models.join(", ")}  replicates=${replicates}  formula: ${proseFor(formula)}`);

  const seq = db.insertTestRun({ runId, suiteId, genomeHash: champ.candidate_hash, round: champ.round, replicates });
  try {
    const scored = await scoreAcrossModels(champ.candidate_hash, suite, refByModel);
    db.finishTestRun(runId, seq, "complete");
    const a = scored.avg;
    console.log(`\ntest #${seq}: ${models.length > 1 ? "AVG " : ""}eval ${f4(a.eval)}  cost ${f4(a.cost)}  steps ${f4(a.steps)}  composite ${f4(a.composite)}`);
    if (models.length > 1) for (const m of models) {
      const x = scored.byModel[m];
      if (x) console.log(`  ${m}: eval ${f4(x.eval)}  cost ${f4(x.cost)}  steps ${f4(x.steps)}  composite ${f4(x.composite)}`);
    }
    const dTrain = champ.eval != null && a.eval != null ? a.eval - champ.eval : null;
    if (dTrain != null) console.log(`champion train eval ${f4(champ.eval)} → test eval ${f4(a.eval)}  (gap ${(dTrain >= 0 ? "+" : "") + dTrain.toFixed(4)})`);
  } catch (err) {
    db.finishTestRun(runId, seq, "failed");
    console.error(`test run failed: ${String(err?.message || err)}`);
    process.exitCode = 1;
  }
  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTest();
}
