// The optimization loop: greedy hill-climb with a memory of failures, driving the mutator's OWN
// stateless evaluator (scripts/eval/evaluate.js) — no skill-eval at runtime (design v2).
//
//   round 0 : evaluate the seed on EVERY selected eval model; each model's cost/steps become that
//             model's normalization reference.
//   round r : a single agent (seeing the full change history + the per-model incumbent scores) makes
//             ONE change -> a candidate genome. Reject if it breaks a reference (cheap, no eval).
//             Otherwise evaluate it on the suite under EVERY selected model and score it. The composite
//             is AVERAGED across the models (composite_m = eval_m - wCost·cost_m/seedCost_m -
//             wSteps·steps_m/seedSteps_m, normalized per model). KEEP iff the AVERAGE composite improved
//             by more than minImprovement; else REJECT — so a kept change must help across models, not
//             just one. A rejected change is discarded and logged; the next round mutates the LAST KEPT
//             incumbent again.
//
// Multiple eval models = skill-eval's matrix idea applied to optimization: cross-model generalization
// only works if every model is in the gate, so all selected models are evaluated each round and the
// mutator agent is handed SEPARATE per-model reports (not just the average), so it can aim for changes
// that hold across models.
//
// Everything persists to ONE mutator.db (db.js): runs · attempts (the change history) · evaluations ·
// cells · tests · genomes. The loop opens an evaluation row + seeds pending cells BEFORE calling
// evaluate(), drives cells live via onCell, then finishEvaluation + scores from the DB. A crash leaves
// a 'running' evaluation whose unfinished cells are re-run on resume (cheaper than reconcileAbandoned).
//
//   node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>]
//        [--rounds N] [--models a,b,c | --model <id>] [--mutator-model <id>] [--replicates N]
//        [--sandbox none|omnigent] [--keep]
//        [--w-cost N] [--w-steps N] [--min-improvement N]   (composite-gate weights — override config.score)
//        [--max-turns N] [--concurrency N]                  (execution — override config defaults)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DATA_DIR, DB_PATH, EVALS_DIR, WORK_DIR, BRIEFING_FILE } from "./config.js";
import { openDb } from "./db.js";
import { makeLauncher } from "./sandbox/index.js";
import { loadSuite } from "./eval/suite.js";
import { evaluate } from "./eval/evaluate.js";
import { commitGenome, genomeDir } from "./genome.js";
import { mutate } from "./mutate.js";
import { checkReferences } from "./critic.js";
import { scoreEvaluation, controlScores } from "./score.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const hasArg = (n) => process.argv.includes(n);
const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));
const sd = (x) => (x == null ? "n/a" : (Number(x) >= 0 ? "+" : "") + Number(x).toFixed(4));

// Reduce a list of per-model score records to their mean (eval/cost/steps/composite). The composite is
// a linear combination, so the mean of per-model composites == composite of the per-model means.
function averageScores(list) {
  const f = list.filter(Boolean);
  const avg = (k) => {
    const v = f.map((x) => x?.[k]).filter((x) => x != null && Number.isFinite(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  return { eval: avg("eval"), cost: avg("cost"), steps: avg("steps"), composite: avg("composite"), n: f.length };
}

// Resolve a suite by config NAME (cfg.suites[name]) or, failing that, by PATH — a skill's own
// eval/<suite>/ dir, passed straight through (suites are drawn from the referenced skill's eval folder).
// The loaded suite.md `name` becomes the canonical suiteId used for the DB + run identity (see runLoop).
function resolveSuite(cfg, nameOrPath) {
  const entry = cfg.suites?.[nameOrPath];
  let dir = typeof entry === "string" ? entry : entry?.dir;
  if (!dir) {
    const candidate = path.isAbsolute(nameOrPath) ? nameOrPath : path.resolve(ROOT, nameOrPath);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) dir = candidate;
  }
  if (!dir) {
    console.error(`unknown suite "${nameOrPath}" — not in config.suites (${Object.keys(cfg.suites ?? {}).join(", ") || "none"}) and not a suite directory`);
    process.exit(1);
  }
  const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
  return { dir: abs, ...loadSuite(abs) };
}

// Deterministic run id from the run's identity, so re-invoking the same experiment (same data-dir)
// RESUMES that run, while a different config / seed starts a fresh run row (multi-run DB, design §5 d4).
// The model SET (sorted — the average gate is order-independent) is part of the identity: optimizing
// against {haiku} and {haiku,sonnet} are DIFFERENT optimizations and must be different runs.
//
// `nonce` is the escape hatch for a deliberate FRESH run: the "New run" launcher passes a unique nonce so
// an otherwise-identical experiment (same skill, suite, models…) gets its OWN run row, kept separately.
// It's folded in ONLY when present, so existing (nonce-less) run ids are unchanged. The "Add rounds"
// (additive) launcher replays the SAME nonce, so it lands on the same id and resumes.
function deriveRunId({ suite, holdout, models, replicates, weights, seedHash, nonce }) {
  const identity = { suite, holdout, models: [...models].sort(), replicates, weights, seedHash };
  if (nonce) identity.nonce = nonce;
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

// The mutator agent's briefing — the run-scoped projection of the change history (design §5: the agent
// is handed THIS rendered file, never the DB). Reads db.attemptsFor(runId), so it sees only its own run.
// With multiple eval models the agent gets the AVERAGE (the optimization target) AND a SEPARATE report
// per model for the incumbent, so it can target changes that hold across models.
function renderForAgent(attempts, incumbent, incumbentByModel, models) {
  const L = [];
  const multi = models.length > 1;
  L.push("# Objective");
  if (multi) {
    L.push(
      `Improve this skill to MAXIMIZE a composite score AVERAGED across ${models.length} eval models ` +
        `(${models.join(", ")}). Within each model the priority is: (1) eval score — most important; ` +
        `(2) COST — lower is better; (3) STEP COUNT — lower is better. The KEEP/REJECT gate is the ` +
        `AVERAGE composite across the models, so a change is kept only if it raises that average — a ` +
        `change that helps one model but hurts another may be rejected. Prefer improvements that hold ` +
        `across ALL models.`
    );
  } else {
    L.push(
      "Improve this skill to MAXIMIZE a composite score. Priority order: (1) eval score — most important; " +
        "(2) COST — lower is better; (3) STEP COUNT — lower is better. A change is KEPT only if it raises the " +
        "composite score, so a small eval gain beats a cost saving, but among eval-neutral changes the cheaper " +
        "/ fewer-step one wins."
    );
  }
  if (incumbent) {
    L.push("");
    L.push(`# Current skill scores (incumbent — round ${incumbent.round})`);
    if (multi) L.push("AVERAGE (the optimization target):");
    L.push(`- eval:      ${f4(incumbent.scores.eval)}`);
    L.push(`- cost:      ${f4(incumbent.scores.cost)}`);
    L.push(`- steps:     ${f4(incumbent.scores.steps)}`);
    L.push(`- composite: ${f4(incumbent.scores.composite)}`);
    const ms = multi ? models.filter((m) => incumbentByModel?.[m]) : [];
    if (ms.length) {
      L.push("");
      L.push("Per eval model:");
      for (const m of ms) {
        const x = incumbentByModel[m];
        L.push(`- ${m}: eval ${f4(x.eval)}, cost ${f4(x.cost)}, steps ${f4(x.steps)}, composite ${f4(x.composite)}`);
      }
    }
  }
  L.push("");
  L.push("# Change history (oldest first)");
  if (!attempts.length) L.push("(none yet)");
  for (const e of attempts) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round} — ${verdict}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null)
      L.push(
        `delta vs incumbent (${multi ? "averaged across models" : "composite"}): eval ${sd(e.d_eval)}, cost ${sd(e.d_cost)}, steps ${sd(e.d_steps)}, composite ${sd(e.d_composite)}`
      );
    if (e.note) L.push(`note: ${e.note}`);
  }
  L.push("");
  L.push(
    "Make ONE focused change to the skill that you expect to raise the composite score. Do NOT repeat a change " +
      "that was REJECTED above. Never leave a broken reference (a pointer to a file you removed)."
  );
  return L.join("\n");
}

export async function runLoop() {
  const cfg = loadConfig();
  const skillDir = path.resolve(arg("--skill-dir", path.join(ROOT, "demo", "seed-skill-clean")));
  const suiteArg = arg("--suite");
  const holdoutArg = arg("--holdout");
  if (!suiteArg) {
    console.error("Usage: node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>] [--rounds N] [--models a,b,c | --model <id>] [--mutator-model <id>] [--replicates N] [--sandbox none|omnigent] [--keep] [--w-cost N] [--w-steps N] [--min-improvement N] [--max-turns N] [--concurrency N]");
    process.exit(1);
  }

  const rounds = Number(arg("--rounds", cfg.rounds));
  // Eval models (skill-eval matrix style): --models a,b,c selects a subset; EVERY selected model is
  // evaluated each round and the gate is the AVERAGE composite across them — all models are weighted
  // EQUALLY and the set is order-independent (deriveRunId sorts it). models[0] is NOT a primary: it only
  // fills the legacy run.model column + the untagged artifacts dir. --model is the single-model shorthand.
  const modelsArg = arg("--models");
  const models = modelsArg
    ? [...new Set(modelsArg.split(",").map((s) => s.trim()).filter(Boolean))]
    : [arg("--model", cfg.model)];
  if (!models.length) { console.error("no eval models — pass --models a,b,c or --model <id>"); process.exit(1); }
  const headlineModel = models[0]; // back-compat only (legacy run.model column + untagged artifacts dir); NOT weighted
  const replicates = Number(arg("--replicates", cfg.replicates));
  const mutatorModel = arg("--mutator-model", cfg.mutatorModel);
  const keep = hasArg("--keep");
  // No-skill floor (design v3 §4): opt-in via --floor or cfg.floor. Round 0 also evaluates the seed with
  // the `control` condition (no skill) per model — a genome-independent reference the dashboard draws as a
  // flat line. Report-only: the optimized eval is unchanged (score.js reads only the skill cells), so the
  // floor is NOT part of the run identity (deriveRunId) — turning it on over an existing run tops up the
  // seed's control cells (ensureEvaluated below) rather than forking a new run.
  const floor = hasArg("--floor") || cfg.floor === true;
  const sandboxMode = arg("--sandbox", cfg.sandbox);
  // Optional fresh-run nonce (see deriveRunId). The "New run" launcher injects one; absent for plain CLI
  // runs so their identity-based resume keeps working.
  const runNonce = arg("--run-nonce");
  // Composite-gate weights + execution knobs: CLI flags (the launcher's "advanced" fields) override the
  // config.json defaults. wCost/wSteps are part of the run IDENTITY (deriveRunId) — different weights mean
  // a different optimization, hence a different run — so "Add rounds" replays them via launchJson below.
  const weights = { wCost: Number(arg("--w-cost", cfg.score.wCost)), wSteps: Number(arg("--w-steps", cfg.score.wSteps)) };
  const minImprovement = Number(arg("--min-improvement", cfg.score.minImprovement));
  const concurrency = Number(arg("--concurrency", cfg.concurrency));
  const maxTurns = Number(arg("--max-turns", cfg.maxTurns));
  // Per-mutate budget: mutateTimeoutMs = INITIAL grace; mutateHeartbeatMs = the smaller idle timeout that
  // takes over once the mutator's transcript starts streaming, reset on each write (sandbox/watchdog.js).
  // So a streaming mutator runs as long as it makes progress; a silent/stalled one is killed ~heartbeat
  // after its last output instead of waiting out the whole initial budget. CLI flag > env > config.json.
  const mutateTimeoutMs = Number(arg("--mutate-timeout-ms", process.env.SKILL_EVAL_MUTATE_TIMEOUT_MS || cfg.mutateTimeoutMs));
  const mutateHeartbeatMs = Number(arg("--mutate-heartbeat-ms", process.env.SKILL_EVAL_MUTATE_HEARTBEAT_MS || cfg.mutateHeartbeatMs));

  for (const m of models) assertModelPriced(cfg, m);
  const launcher = makeLauncher({ ...cfg, sandbox: sandboxMode });
  const suite = resolveSuite(cfg, suiteArg);
  const holdout = holdoutArg ? resolveSuite(cfg, holdoutArg) : null;
  // Canonical suite identity = the suite.md `name` (suiteId). For config suites the config key already
  // equals it (so run ids are unchanged); for a skill-eval suite passed by PATH this records a clean
  // suite id the dashboard matches eval rows on. Falls back to the raw arg for legacy (no-suite.md) dirs.
  const suiteName = suite.suiteId ?? suiteArg;
  const holdoutName = holdout ? (holdout.suiteId ?? holdoutArg) : null;

  const db = openDb(DB_PATH);
  fs.mkdirSync(EVALS_DIR, { recursive: true });

  // The per-cell DB settler — shared by the main evaluate() and the floor top-up.
  const onCellFor = (evalId) => (u) => {
    const cell = { condition: u.condition, task: u.task, replicate: u.replicate };
    if (u.status === "complete") db.ingestCellTests(evalId, cell, { scoreSum: u.scoreSum, total: u.total, tests: u.tests });
    else if (u.metrics) db.writeCellBuild(evalId, cell, u.metrics, u.status);
    else db.setCellStatus(evalId, cell, u.status);
  };

  // Evaluate ONE genome against ONE suite UNDER ONE model, persisting to the DB. Cache-hits a complete
  // evaluation; resumes a 'running' one (re-runs only its not-yet-complete cells). Returns the evalId.
  // `mdl` is passed explicitly per model by scoreAcrossModels. The headline model uses the untagged
  // artifacts dir and the rest get a model-tagged one, purely so each model's cells live in (and prune
  // from) their own dir — the model is also encoded in every cell's filename, so this is just path
  // hygiene, not a weighting. `conditions` defaults to skill-only; the floor adds 'control' at the seed.
  async function ensureEvaluated(hash, s, parentHash, mdl = headlineModel, conditions = ["skill"]) {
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

    const onCell = onCellFor(evalId);

    await evaluate(genomeDir(hash), s.dir, {
      model: mdl,
      replicates,
      concurrency,
      maxTurns,
      conditions,
      workDir,
      launcher,
      onCell,
      skip,
    });
    db.finishEvaluation(evalId);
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
  // `conditions` defaults to skill-only; the round-0 seed-on-train path passes ['skill','control'] when the
  // no-skill floor is on, so each model's seed eval also carries its control cells (read back by floorReport).
  async function scoreAcrossModels(hash, s, refByModel, conditions = ["skill"]) {
    const byModel = {};
    for (const m of models) {
      const evalId = await ensureEvaluated(hash, s, null, m, conditions);
      byModel[m] = scoreEvaluation(db, cfg, evalId, refByModel?.[m] ?? { cost: 1, steps: 1 }, weights);
    }
    return { byModel, avg: averageScores(Object.values(byModel)) };
  }

  // The no-skill floor's seed conditions: only the TRAIN suite, only when --floor is on. Control is
  // genome-independent and measured once (at the seed), so it never touches candidate rounds or holdout.
  const seedConditions = (s) => (floor && s === suite ? ["skill", "control"] : ["skill"]);

  // Per-model no-skill floor (control eval/cost/steps) read back from each model's seed train eval — kept
  // SEPARATE per model (no averaging): the console report and the dashboard each draw one floor per model.
  function floorByModel() {
    const out = {};
    for (const m of models) {
      const ev = db.evaluationFor({ genomeHash: seedHash, model: m, replicates, suiteId: suite.suiteId, split: suite.split });
      out[m] = ev ? controlScores(db, cfg, ev.id) : null;
    }
    return out;
  }
  function floorReport(seedByModel) {
    const fbm = floorByModel();
    console.log(`\nno-skill floor (control — the bare agent, no skill; per model):`);
    for (const m of models) {
      const c = fbm[m];
      if (!c || c.eval == null) { console.log(`  ${m}: (no control data)`); continue; }
      const skillEval = seedByModel?.[m]?.eval;
      const adds = skillEval != null ? `   seed skill adds ${sd(skillEval - c.eval)} → eval ${f4(skillEval)}` : "";
      console.log(`  ${m}: eval ${f4(c.eval)}${adds}`);
    }
  }

  console.log(`skill mutator v2 — hill-climb on composite (eval > cost > steps), self-contained (no skill-eval at runtime)`);
  console.log(`models=${models.join(", ")}${models.length > 1 ? " (gate = AVERAGE composite)" : ""} replicates=${replicates} rounds=${rounds} mutator=${mutatorModel} sandbox=${launcher.mode}`);
  console.log(`weights: wCost=${weights.wCost} wSteps=${weights.wSteps}  minImprovement=${minImprovement}`);
  console.log(`mutate budget: initial ${Math.round(mutateTimeoutMs / 1000)}s, then heartbeat ${Math.round(mutateHeartbeatMs / 1000)}s idle (reset while the mutator streams)`);
  console.log(`suite=${suiteName}${holdout ? `  holdout=${holdoutName} (report only)` : ""}${floor ? "  no-skill floor=on (report only)" : ""}`);

  // Round 0: the seed. Each model's seed cost/steps set that model's normalization reference.
  const seedHash = commitGenome(skillDir).hash;
  db.insertGenome(seedHash, null);
  const runId = deriveRunId({ suite: suiteName, holdout: holdoutName, models, replicates, weights, seedHash, nonce: runNonce });
  // The exact spec to replay this run later (the "Add rounds" launcher reads it to resume THIS id with a
  // higher --rounds). Store the original suite/holdout ARGS (paths or config names) so resolution — and so
  // the derived suiteId, hence the run id — reproduces identically.
  const launchJson = JSON.stringify({ skillDir, suite: suiteArg, holdout: holdoutArg, models, replicates, mutatorModel, sandbox: sandboxMode, wCost: weights.wCost, wSteps: weights.wSteps, minImprovement, maxTurns, concurrency, floor, nonce: runNonce ?? null });

  let attempts = db.attemptsFor(runId);
  // Per-model normalization refs (each model's OWN seed cost/steps) — the gate divides each model's
  // cost/steps by its own seed, so a cheap model can't dominate. Derived at runtime from the seed eval
  // (cached in the DB → no extra spend), so they're never persisted on the run row.
  const refByModel = {};
  if (!attempts.length) {
    db.startRun({ id: runId, suite: suiteName, holdout: holdoutName, model: headlineModel, models, mutatorModel, replicates, weights, seedHash, status: "running", launchJson });
    db.bumpRoundsTarget(runId, rounds); // seed the round CAP from --rounds (the loop re-reads it each round)
    // Open the round-0 (seed) node NOW — before the eval — so the dashboard shows a live card whose
    // build/grade bars fill as the seed's cells complete, like rounds 1+ (which record the attempt before
    // scoring). Scores/verdict settle below via setAttemptOutcome. Without this the seed card only appears
    // once the entire seed eval is done, i.e. it shows up already finished (no bars filling live).
    db.recordAttempt({ runId, round: 0, candidateHash: seedHash, parentHash: null, summary: "seed", reasoning: null, accepted: true });
    // Measure each model's raw seed cost/steps (ref omitted → raw) → per-model reference. With --floor on
    // this same seed-on-train eval also runs the control cells (seedConditions), measured once for the run.
    const seedRaw = await scoreAcrossModels(seedHash, suite, null, seedConditions(suite));
    for (const m of models) refByModel[m] = { cost: seedRaw.byModel[m]?.cost ?? 1, steps: seedRaw.byModel[m]?.steps ?? 1 };
    const seed = await scoreAcrossModels(seedHash, suite, refByModel, seedConditions(suite));
    db.setAttemptOutcome(runId, 0, { scores: seed.avg, accepted: true });
    logRound(0, `seed ${seedHash.slice(0, 12)}`, seed, null);
    if (floor) floorReport(seed.byModel);
    attempts = db.attemptsFor(runId);
  } else {
    // Re-open the run as running for the dashboard: it was finished 'complete', but we're resuming (e.g.
    // "Add rounds") and about to run more rounds, so the live launch stream + banner must read as active
    // again. finishRun settles it back to 'complete' at the end. (Symmetric with startRun on the fresh path.)
    db.markRunRunning(runId);
    db.bumpRoundsTarget(runId, rounds); // honor the (resumed) --rounds as a cap floor; MAX keeps any higher one
    // Rebuild per-model refs from the cached seed evals (round 0 is complete → cache hits, no spend) —
    // the refs are always derived at runtime, never read from the run row. With --floor newly turned on
    // over an existing run, seedConditions tops up the seed's control cells here (design v3 §4.2).
    const seedRaw = await scoreAcrossModels(seedHash, suite, null, seedConditions(suite));
    for (const m of models) refByModel[m] = { cost: seedRaw.byModel[m]?.cost ?? 1, steps: seedRaw.byModel[m]?.steps ?? 1 };
    // A crash between opening the seed card and settling its score leaves round 0 unsettled; settle it now
    // from the (cached / resumed) seed eval so the incumbent has real scores — resume relies on round 0
    // being a settled, accepted incumbent.
    const seed0 = attempts.find((a) => a.round === 0);
    if (seed0 && seed0.composite == null) {
      const seed = await scoreAcrossModels(seedHash, suite, refByModel, seedConditions(suite));
      db.setAttemptOutcome(runId, 0, { scores: seed.avg, accepted: true });
      attempts = db.attemptsFor(runId);
    }
    if (floor) floorReport(seedRaw.byModel);
    console.log(`\nresuming — ${attempts.length} prior round(s) in run ${runId}`);
  }

  const incumbentFrom = (rows) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const e = rows[i];
      if (e.accepted && e.candidate_hash) {
        return { round: e.round, candidateHash: e.candidate_hash, scores: { eval: e.eval, cost: e.cost, steps: e.steps, composite: e.composite } };
      }
    }
    return null;
  };
  let incumbent = incumbentFrom(attempts);
  // Per-model breakdown of the incumbent for the agent briefing (cache hits → no spend).
  let incumbentByModel = incumbent ? (await scoreAcrossModels(incumbent.candidateHash, suite, refByModel)).byModel : {};
  let startRound = attempts[attempts.length - 1].round + 1;

  // How many times a broken-reference candidate is handed BACK to the mutator to fix in-context before the
  // round is abandoned as an error. Each retry re-invokes it on its OWN previous (broken) output with the
  // critic's complaint — so a structural slip becomes feedback it corrects, not a thrown-away round.
  const criticRetries = Number(process.env.SKILL_EVAL_CRITIC_RETRIES ?? 2);

  // The cap is DYNAMIC: the loop condition re-reads rounds_target every iteration, so "Add rounds" (which
  // raises the cap server-side) extends a RUNNING loop with no new process. Falls back to the --rounds arg
  // for legacy/CLI runs with no stored cap.
  for (let r = startRound; r <= (db.roundsTarget(runId) ?? rounds); r++) {
    fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), incumbent, incumbentByModel, models));

    // Mutate → run the cheap reference critic. A broken reference is handed BACK to the mutator (it edits
    // its OWN previous attempt with the complaint) and it retries; only an unfixable result after
    // `criticRetries` tries — or a genuine mutate failure — ends the round as an error (no eval spent).
    let candidateDir = path.join(WORK_DIR, `round-${r}`);
    let base = genomeDir(incumbent.candidateHash);
    let feedback = null;
    let m, refs;
    for (let attempt = 0; ; attempt++) {
      m = await mutate(base, candidateDir, { historyFile: BRIEFING_FILE, model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs, feedback });
      if (!m.ok) break; // genuine mutate failure → reported below
      refs = checkReferences(candidateDir);
      if (refs.ok || attempt >= criticRetries) break;
      const why = refs.broken.map((b) => `${b.kind} → ${b.ref} (in ${b.file})`).join("; ");
      console.log(`\nround ${r}: broken reference — asking the mutator to fix in-context (try ${attempt + 1}/${criticRetries}): ${why}`);
      feedback =
        `Your previous edit left ${refs.broken.length} broken reference(s): ${why}. The files in your working ` +
        `directory ARE that previous attempt — fix EVERY broken reference (point it at a real file, or remove the ` +
        `pointer) while keeping your intended improvement. Never leave a pointer to a file that does not exist.`;
      base = candidateDir;                                  // continue from the agent's own (broken) output
      candidateDir = path.join(WORK_DIR, `round-${r}.fix${attempt + 1}`);
    }

    if (!m.ok) {
      db.recordAttempt({ runId, round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `mutate failed: ${m.reason}` });
      console.log(`\nround ${r}: ERROR — mutate failed (${m.reason})`);
      continue;
    }
    if (!refs.ok) {
      const why = refs.broken.map((b) => `${b.kind}:${b.ref}`).join("; ");
      db.recordAttempt({ runId, round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `broken reference (unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"}): ${why}` });
      console.log(`\nround ${r}: ERROR — broken reference unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"} (${why})`);
      continue;
    }

    const cand = commitGenome(candidateDir);
    if (cand.hash === incumbent.candidateHash) {
      db.recordAttempt({ runId, round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: incumbent.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change" });
      console.log(`\nround ${r}: REJECTED — change was a no-op`);
      continue;
    }
    db.insertGenome(cand.hash, incumbent.candidateHash);

    // Record the round NOW (before eval) so the dashboard shows a live node; settle the verdict after.
    db.recordAttempt({ runId, round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning });

    const cs = await scoreAcrossModels(cand.hash, suite, refByModel);
    const s = cs.avg;
    const deltas = {
      eval: s.eval - incumbent.scores.eval,
      cost: s.cost - incumbent.scores.cost,
      steps: s.steps - incumbent.scores.steps,
      composite: s.composite - incumbent.scores.composite,
    };
    const accepted = deltas.composite > minImprovement;
    db.setAttemptOutcome(runId, r, { scores: s, deltas, accepted });

    console.log(`\nround ${r} (${cand.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
    logRound(r, null, cs, deltas);
    if (accepted) {
      incumbent = { round: r, candidateHash: cand.hash, scores: s };
      incumbentByModel = cs.byModel;
      console.log(`  KEEP — ${models.length > 1 ? "average " : ""}composite improved`);
    } else {
      console.log(`  REJECT — ${models.length > 1 ? "average " : ""}composite did not improve (next round mutates the last kept incumbent)`);
    }
  }

  // Champion + optional generalization report.
  const champ = incumbent;
  console.log(`\nchampion: round ${champ.round} ${champ.candidateHash.slice(0, 12)}  composite ${f4(champ.scores.composite)} (eval ${f4(champ.scores.eval)}, cost ${f4(champ.scores.cost)}, steps ${f4(champ.scores.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidateHash)}`);

  if (holdout) {
    const seedHold = await scoreAcrossModels(seedHash, holdout, refByModel);
    const champHold = await scoreAcrossModels(champ.candidateHash, holdout, refByModel);
    const seedOptEval = db.attemptsFor(runId)[0].eval;
    const dOpt = champ.scores.eval - seedOptEval;
    const dHold = champHold.avg.eval - seedHold.avg.eval;
    console.log(`\ngeneralization (report only): eval improvement on ${suiteName} ${sd(dOpt)} vs on held-out ${holdoutName} ${sd(dHold)}  (gap ${sd(dOpt - dHold)})`);
    if (models.length > 1) for (const mm of models) {
      const dh = (champHold.byModel[mm]?.eval ?? 0) - (seedHold.byModel[mm]?.eval ?? 0);
      console.log(`    ${mm}: held-out eval ${sd(dh)}`);
    }
    if (dOpt - dHold > Math.max(0.02, 0.5 * Math.abs(dOpt))) console.log(`  ⚠ the gain does not transfer well to held-out tasks — the suite may be too narrow / overfit.`);
  }

  db.finishRun(runId, "complete");
  db.close();

  // Per-round console line: the AVERAGE (and, with >1 model, each model's eval/composite).
  function logRound(round, label, scored, deltas) {
    const a = scored.avg;
    const tag = label ? `round ${round} (${label}): ` : "";
    const d = (k) => (deltas ? ` (${sd(deltas[k])})` : "");
    const lead = models.length > 1 ? "AVG " : "";
    console.log(`  ${tag}${lead}eval ${f4(a.eval)}${d("eval")}  cost ${f4(a.cost)}${d("cost")}  steps ${f4(a.steps)}${d("steps")}  composite ${f4(a.composite)}${d("composite")}`);
    if (models.length > 1) {
      for (const mm of models) {
        const x = scored.byModel[mm];
        if (x) console.log(`    ${mm}: eval ${f4(x.eval)}  cost ${f4(x.cost)}  steps ${f4(x.steps)}  composite ${f4(x.composite)}`);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLoop();
}
