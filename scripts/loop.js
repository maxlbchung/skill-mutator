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
//             by more than the gate threshold — max(minImprovement, gateZ·SE of the PAIRED per-task
//             composite deltas vs the incumbent, pipeline §2) — else REJECT; so a kept change must help
//             across models AND clear the replicate noise actually observed. A rejected change is
//             discarded and logged; the next round mutates the LAST KEPT incumbent again.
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
//        [--w-cost N] [--w-steps N] [--min-improvement N] [--gate-z N]   (composite-gate weights + noise gate — override config.score)
//        [--max-turns N] [--concurrency N] [--critic-retries N] [--distill-every N]   (execution — override config defaults)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DATA_DIR, DB_PATH, EVALS_DIR, WORK_DIR, BRIEFING_FILE } from "./config.js";
import { openDb } from "./db.js";
import { makeLauncher } from "./sandbox/index.js";
import { loadSuite } from "./eval/suite.js";
import { makeEvaluator } from "./evaluator.js";
import { commitGenome, genomeDir } from "./genome.js";
import { mutate } from "./mutate.js";
import { distill } from "./distill.js";
import { checkReferences } from "./critic.js";
import { controlScores, perTaskScores } from "./score.js";
import { diffGenomes } from "./diff.js";
import { defaultCompositeFrom, canonicalize, activeMetrics, maximizeSentence, proseFor } from "./formulas.js";
import { getStrategy, DEFAULT_STRATEGY } from "./strategies/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const hasArg = (n) => process.argv.includes(n);
const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));
const sd = (x) => (x == null ? "n/a" : (Number(x) >= 0 ? "+" : "") + Number(x).toFixed(4));

// Resolve a suite by config NAME (cfg.suites[name]) or, failing that, by PATH — a skill's own
// eval/<suite>/ dir, passed straight through (suites are drawn from the referenced skill's eval folder).
// The loaded suite.md `name` becomes the canonical suiteId used for the DB + run identity (see runLoop).
// Exported for test-run.js, which resolves the user-picked test suite the same way.
export function resolveSuite(cfg, nameOrPath) {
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
export function deriveRunId({ suite, holdout, models, replicates, weights, seedHash, nonce, strategy, strategyOpts, formula, defaultFormula }) {
  const identity = { suite, holdout, models: [...models].sort(), replicates, weights, seedHash };
  if (nonce) identity.nonce = nonce;
  // v4: fold strategy + formula in only when non-default so every existing greedy-composite run keeps
  // its exact id (and its resume path). `defaultFormula` is passed by the caller so the "same shape as
  // today" check is done here, not at call sites.
  if (strategy && strategy !== DEFAULT_STRATEGY) identity.strategy = strategy;
  if (strategyOpts && Object.keys(strategyOpts).length) identity.strategyOpts = strategyOpts;
  if (formula && defaultFormula && canonicalize(formula) !== canonicalize(defaultFormula)) identity.formula = canonicalize(formula);
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

// How much "what actually changed" evidence the briefing carries: full file diffs (candidate vs its
// parent, from the immutable genome store) for the most recent DIFF_ATTEMPTS attempts, each capped at
// DIFF_MAX_LINES output lines. Older attempts keep just their summary/reasoning — the diffs are what
// make "do NOT repeat a REJECTED change" enforceable (summaries are self-reported and non-unique).
const DIFF_ATTEMPTS = 10;
const DIFF_MAX_LINES = 80;

// How many failing tasks get worst-rollout evidence in the briefing (pipeline §1): the task, the
// agent's deliverable, the grader verdict, and the transcript tail, assembled at capture (excerpt.js
// buildEvidence, capped at EVIDENCE_MAX_CHARS) — so the briefing's evidence is bounded by
// EXCERPT_TASKS × that cap.
const EXCERPT_TASKS = 3;

// The mutator agent's briefing — the run-scoped projection of the change history (design §5: the agent
// is handed THIS rendered file, never the DB). Reads db.attemptsFor(runId), so it sees only its own run.
// With multiple eval models the agent gets the AVERAGE (the optimization target) AND a SEPARATE report
// per model for the incumbent, so it can target changes that hold across models. `failures` (per-task /
// per-test means of the incumbent's train eval) points the agent at where points are actually lost.
function renderForAgent(attempts, incumbent, incumbentByModel, models, { failures = null, formula = null, strategyHint = null, meta = null } = {}) {
  const L = [];
  const multi = models.length > 1;
  // v4: the objective's priority clause is DERIVED from the formula (proseFor / maximizeSentence).
  // The multi/single-model AVERAGING frame remains a run-config concern and stays in this file, so a
  // priority swap ("pure eval") never accidentally rewords the multi-model gate.
  const priority = maximizeSentence(formula);
  const activeSet = activeMetrics(formula);
  const hasEval = activeSet.has("eval");
  const hasCost = activeSet.has("cost");
  const hasSteps = activeSet.has("steps");
  L.push("# Objective");
  if (multi) {
    L.push(
      `Improve this skill to raise a score AVERAGED across ${models.length} eval models ` +
        `(${models.join(", ")}). ${priority} The KEEP/REJECT gate is the AVERAGE composite across the models, ` +
        `so a change is kept only if it raises that average — a change that helps one model but hurts ` +
        `another may be rejected. Prefer improvements that hold across ALL models.`
    );
  } else {
    L.push(`Improve this skill to raise the composite score. ${priority} A change is KEPT only if it raises the composite.`);
  }
  // strategyHint (e.g. branching's per-candidate "produce a change different from these siblings")
  // rides directly under the objective — it is per-candidate policy, not global instruction.
  if (strategyHint) {
    L.push("");
    L.push("# This round");
    L.push(strategyHint);
  }
  // The distilled meta skill (pipeline §3): cross-round lessons about which KINDS of edits get
  // kept/rejected on this suite, re-derived from the full attempt log every distillEvery rounds.
  // Optimizer-side memory only — it never ships with the skill.
  if (meta) {
    L.push("");
    L.push("# Distilled lessons from this run (what kinds of edits work on this suite)");
    L.push(meta.trim());
  }
  if (incumbent) {
    L.push("");
    L.push(`# Current skill scores (incumbent — round ${incumbent.round})`);
    if (multi) L.push("AVERAGE (the optimization target):");
    if (hasEval) L.push(`- eval:      ${f4(incumbent.scores.eval)}`);
    if (hasCost) L.push(`- cost:      ${f4(incumbent.scores.cost)}`);
    if (hasSteps) L.push(`- steps:     ${f4(incumbent.scores.steps)}`);
    L.push(`- composite: ${f4(incumbent.scores.composite)}`);
    const ms = multi ? models.filter((m) => incumbentByModel?.[m]) : [];
    if (ms.length) {
      L.push("");
      L.push("Per eval model:");
      for (const m of ms) {
        const x = incumbentByModel[m];
        const parts = [];
        if (hasEval) parts.push(`eval ${f4(x.eval)}`);
        if (hasCost) parts.push(`cost ${f4(x.cost)}`);
        if (hasSteps) parts.push(`steps ${f4(x.steps)}`);
        parts.push(`composite ${f4(x.composite)}`);
        L.push(`- ${m}: ${parts.join(", ")}`);
      }
    }
  }
  // Failure evidence: which tasks the INCUMBENT loses points on, and on which grader tests — so the
  // agent can target actual failures instead of guessing. Worst tasks first; perfect tasks named so an
  // eval-saturated incumbent visibly redirects effort to cost/steps.
  if (failures?.length) {
    const losing = failures.filter((t) => t.failing.length);
    L.push("");
    L.push("# Incumbent failure evidence (training suite, worst tasks first)");
    if (!losing.length) {
      L.push("Every task already scores full marks — eval cannot rise; improvements must come from cost/steps.");
    } else {
      L.push(`Per-task mean test scores for the incumbent (averaged across replicates${multi ? " and models" : ""}). Target these failures:`);
      for (const t of losing.slice(0, 8)) {
        L.push(`- task ${t.task} (mean ${f4(t.mean)}) — failing tests: ${t.failing.slice(0, 6).map((x) => `${x.name} ${f4(x.mean)}`).join(", ")}`);
      }
      // Worst-rollout excerpts (pipeline §1: trajectory evidence, not just score aggregates) — HOW
      // the worst replicate of the worst tasks actually went wrong, captured from the incumbent's
      // train-eval transcripts before those artifacts were pruned.
      for (const t of losing.filter((x) => x.excerpt).slice(0, EXCERPT_TASKS)) {
        L.push("");
        L.push(`Worst rollout for task ${t.task} (the task, what the agent delivered, the grader's verdict, and how the rollout went — diagnose WHY it failed before choosing your change):`);
        L.push("````");
        L.push(t.excerpt);
        L.push("````");
      }
    }
    // Success evidence (pipeline §1): the tasks that PASS, via which tests — so the agent has a model
    // of which skill sections are load-bearing and doesn't "clean up" text that quietly carries them.
    const perfect = failures.filter((t) => !t.failing.length);
    if (perfect.length) {
      L.push("");
      L.push("Tasks already at full score — the skill text they rely on is load-bearing; preserve the behavior that carries them:");
      for (const t of perfect) L.push(`- task ${t.task} — passing tests: ${t.passing.slice(0, 8).map((x) => x.name).join(", ")}`);
    }
  }
  L.push("");
  L.push("# Change history (oldest first)");
  if (!attempts.length) L.push("(none yet)");
  const diffFrom = Math.max(0, attempts.length - DIFF_ATTEMPTS); // full diffs only for the most recent attempts
  for (let i = 0; i < attempts.length; i++) {
    const e = attempts[i];
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round} — ${verdict}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null) {
      const parts = [];
      if (hasEval) parts.push(`eval ${sd(e.d_eval)}`);
      if (hasCost) parts.push(`cost ${sd(e.d_cost)}`);
      if (hasSteps) parts.push(`steps ${sd(e.d_steps)}`);
      parts.push(`composite ${sd(e.d_composite)}`);
      L.push(`delta vs incumbent (${multi ? "averaged across models" : "composite"}): ${parts.join(", ")}`);
    }
    if (e.note) L.push(`note: ${e.note}`);
    // The attempt's ACTUAL file changes (candidate genome vs its parent, from the immutable genome
    // store). Skipped for the seed (no parent), failed mutates (no candidate), and pruned genome dirs.
    if (i >= diffFrom && e.candidate_hash && e.parent_hash && e.note !== "no change") {
      const d = diffGenomes(genomeDir(e.parent_hash), genomeDir(e.candidate_hash), { maxLines: DIFF_MAX_LINES });
      if (d) {
        L.push("diff vs parent:");
        L.push("````diff");
        L.push(d);
        L.push("````");
      }
    }
  }
  L.push("");
  L.push(
    "Make ONE focused change to the skill that you expect to raise the composite score — a change, an " +
      "addition, or a deletion; rewriting a section, adding a new file (e.g. a worked example or reference), " +
      "or deleting dead weight are all in scope, as long as it is one coherent change. Do NOT repeat a change " +
      "that was REJECTED above — the diffs show exactly what each attempt changed, so avoid re-making an " +
      "equivalent edit under a different description. Preserve what already works: tasks listed at full score " +
      "rely on the current skill text, so correct the failures without weakening what carries the passes. " +
      "Never leave a broken reference (a pointer to a file you removed)."
  );
  return L.join("\n");
}

// The distillation input (pipeline §3): the FULL attempt log, compact — summaries/reasonings/verdicts/
// deltas, no diffs. Unlike the briefing (which truncates to DIFF_ATTEMPTS), the distiller always sees
// every attempt: the lessons are re-derived from scratch each time, so a wrong distilled lesson cannot
// outlive the next distillation.
function renderHistoryForDistill(attempts) {
  const L = ["# Full attempt log (every round, oldest first)"];
  for (const e of attempts) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round}${e.sequence ? `.${e.sequence}` : ""} — ${verdict}${e.strategy_role ? ` (${e.strategy_role})` : ""}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null) L.push(`delta vs incumbent: eval ${sd(e.d_eval)}, cost ${sd(e.d_cost)}, steps ${sd(e.d_steps)}, composite ${sd(e.d_composite)}`);
    if (e.note) L.push(`note: ${e.note}`);
  }
  return L.join("\n");
}

export async function runLoop() {
  const cfg = loadConfig();
  const skillDir = path.resolve(arg("--skill-dir", path.join(ROOT, "demo", "seed-skill-clean")));
  const suiteArg = arg("--suite");
  const holdoutArg = arg("--holdout");
  if (!suiteArg) {
    console.error("Usage: node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>] [--rounds N] [--models a,b,c | --model <id>] [--mutator-model <id>] [--replicates N] [--sandbox none|omnigent] [--keep] [--w-cost N] [--w-steps N] [--min-improvement N] [--gate-z N] [--max-turns N] [--concurrency N] [--critic-retries N] [--distill-every N]");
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
  // Noise calibration for the KEEP gate (pipeline §2): the mean PAIRED per-task composite delta must
  // clear max(minImprovement, gateZ · SE(paired deltas)). 0 disables (raw minImprovement gate). Like
  // minImprovement, NOT part of the run identity — it tunes acceptance, not what is being optimized.
  const gateZ = Number(arg("--gate-z", cfg.score.gateZ));
  // Meta-skill distillation cadence (pipeline §3): every N rounds re-distill the run's lessons from
  // the full attempt log into the briefing. 0 = off.
  const distillEvery = Number(arg("--distill-every", cfg.distillEvery));

  // v4: resolve the strategy + the score formula. Both are optional and default to the greedy /
  // composite pair that reproduces today's behavior byte-for-byte. Precedence for formula:
  // --formula-json (inline) > --formula (file) > cfg.formula > defaultCompositeFrom(cfg.score).
  const strategyId = arg("--strategy", cfg.strategy ?? DEFAULT_STRATEGY);
  const strategy = getStrategy(strategyId);
  if (!strategy) { console.error(`unknown --strategy "${strategyId}" — valid: greedy, branching, crossover, population`); process.exit(1); }
  const strategyOptsArg = arg("--strategy-opts");
  let strategyOpts = { ...(cfg.strategyOpts ?? {}) };
  if (strategyOptsArg) {
    try { strategyOpts = { ...strategyOpts, ...JSON.parse(strategyOptsArg) }; }
    catch (e) { console.error(`--strategy-opts must be valid JSON: ${e.message}`); process.exit(1); }
  }
  const defaultFormula = defaultCompositeFrom({ wCost: weights.wCost, wSteps: weights.wSteps });
  const formulaJsonArg = arg("--formula-json");
  const formulaFileArg = arg("--formula");
  let formula = defaultFormula;
  try {
    if (formulaJsonArg) formula = JSON.parse(formulaJsonArg);
    else if (formulaFileArg) formula = JSON.parse(fs.readFileSync(formulaFileArg, "utf-8"));
    else if (cfg.formula) formula = cfg.formula;
  } catch (e) {
    console.error(`--formula-json / --formula must be valid JSON: ${e.message}`);
    process.exit(1);
  }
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

  // The cached evaluator (evaluator.js — shared with the on-demand test runner): ensureEvaluated
  // cache-hits/resumes per (genome, suite, model, replicates); scoreAcrossModels reduces every selected
  // model's scores to the gate's AVERAGE. `conditions` defaults to skill-only; the round-0 seed-on-train
  // path passes ['skill','control'] when the no-skill floor is on (read back by floorReport).
  const { scoreAcrossModels } = makeEvaluator({ db, cfg, launcher, models, replicates, concurrency, maxTurns, keep, formula });

  // Evidence for the briefing (pipeline §1): per-(task, test) mean scores of the incumbent's train
  // evaluations, averaged across the selected models (each weighted equally, like the gate). Returns
  // [{ task, mean, failing, passing, excerpt }] sorted worst-task first — `failing`/`passing` split
  // the tests at full score (success evidence: what is load-bearing), and `excerpt` is the stored
  // worst-rollout transcript tail for the task (first model that captured one wins; the excerpts are
  // per-model but the briefing shows one trajectory per task).
  function failureEvidence(byModel) {
    const acc = new Map(); // task -> Map(testName -> { sum, n })
    const excerptByTask = new Map();
    for (const m of Object.keys(byModel ?? {})) {
      const evalId = byModel[m]?.evalId;
      if (!evalId) continue;
      for (const r of db.testStatsFor(evalId)) {
        const tests = acc.get(r.task) ?? acc.set(r.task, new Map()).get(r.task);
        const e = tests.get(r.name) ?? { sum: 0, n: 0 };
        e.sum += r.mean_score;
        e.n += 1;
        tests.set(r.name, e);
      }
      for (const e of db.excerptsFor(evalId)) {
        if (e.excerpt && !excerptByTask.has(e.task)) excerptByTask.set(e.task, e.excerpt);
      }
    }
    const out = [];
    for (const [task, tests] of acc) {
      const ts = [...tests].map(([name, e]) => ({ name, mean: e.sum / e.n }));
      const mean = ts.reduce((a, x) => a + x.mean, 0) / ts.length;
      out.push({
        task,
        mean,
        failing: ts.filter((x) => x.mean < 0.999).sort((x, y) => x.mean - y.mean),
        passing: ts.filter((x) => x.mean >= 0.999),
        excerpt: excerptByTask.get(task) ?? null,
      });
    }
    return out.sort((x, y) => x.mean - y.mean);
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

  console.log(`skill mutator v4 — pluggable strategies + custom formula, self-contained (no skill-eval at runtime)`);
  console.log(`models=${models.join(", ")}${models.length > 1 ? " (gate = AVERAGE composite)" : ""} replicates=${replicates} rounds=${rounds} mutator=${mutatorModel} sandbox=${launcher.mode}`);
  console.log(`strategy=${strategy.id}${Object.keys(strategyOpts).length ? ` ${JSON.stringify(strategyOpts)}` : ""}  formula: ${proseFor(formula)}  minImprovement=${minImprovement}  gateZ=${gateZ}${gateZ > 0 ? " (keep must clear max(minImprovement, gateZ·SE of paired per-task deltas))" : ""}${distillEvery > 0 ? `  distillEvery=${distillEvery}` : ""}`);
  console.log(`mutate budget: initial ${Math.round(mutateTimeoutMs / 1000)}s, then heartbeat ${Math.round(mutateHeartbeatMs / 1000)}s idle (reset while the mutator streams)`);
  console.log(`suite=${suiteName}${holdout ? `  test suite=${holdoutName} (NOT auto-run — test on demand from the dashboard)` : ""}${floor ? "  no-skill floor=on (report only)" : ""}`);

  // Round 0: the seed. Each model's seed cost/steps set that model's normalization reference.
  const seedHash = commitGenome(skillDir).hash;
  db.insertGenome(seedHash, null);
  const runId = deriveRunId({ suite: suiteName, holdout: holdoutName, models, replicates, weights, seedHash, nonce: runNonce, strategy: strategy.id, strategyOpts, formula, defaultFormula });
  // The exact spec to replay this run later (the "Add rounds" launcher reads it to resume THIS id with a
  // higher --rounds). Store the original suite/holdout ARGS (paths or config names) so resolution — and so
  // the derived suiteId, hence the run id — reproduces identically.
  // v4: launchJson carries strategy + strategyOpts + formula so "Add rounds" reproduces both the
  // search topology and the value function. Only strategy + non-default formula affect the run id
  // (deriveRunId above); strategyOpts always affects it (empty {} folds to nothing).
  const launchJson = JSON.stringify({ skillDir, suite: suiteArg, holdout: holdoutArg, models, replicates, mutatorModel, sandbox: sandboxMode, wCost: weights.wCost, wSteps: weights.wSteps, minImprovement, gateZ, distillEvery, maxTurns, concurrency, floor, nonce: runNonce ?? null, strategy: strategy.id, strategyOpts, formula });

  let attempts = db.attemptsFor(runId);
  // Per-model normalization refs (each model's OWN seed cost/steps) — the gate divides each model's
  // cost/steps by its own seed, so a cheap model can't dominate. Derived at runtime from the seed eval
  // (cached in the DB → no extra spend), so they're never persisted on the run row.
  const refByModel = {};
  if (!attempts.length) {
    db.startRun({ id: runId, suite: suiteName, holdout: holdoutName, model: headlineModel, models, mutatorModel, replicates, weights, seedHash, status: "running", launchJson, strategy: strategy.id, strategyOpts, formula });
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

  // Paired per-task composite deltas, candidate vs the CURRENT incumbent (pipeline §2): same task
  // under the same model → one pair, so task difficulty cancels and the spread of the deltas measures
  // the replicate noise the gate must clear. Pairs pool across models (each model contributes its own
  // task pairs — equal weight, like the gate's average). Reads only the DB (no extra eval spend).
  // Returns { mean, se, n } or null when there is nothing to pair (e.g. round 0 has no incumbent eval).
  function pairedVsIncumbent(candByModel) {
    const ds = [];
    for (const m of models) {
      const a = candByModel?.[m]?.evalId;
      const b = incumbentByModel?.[m]?.evalId;
      if (!a || !b || a === b) continue;
      const ref = refByModel[m] ?? { cost: 1, steps: 1 };
      const cand = new Map(perTaskScores(db, cfg, a, ref, formula).map((t) => [t.task, t.composite]));
      for (const t of perTaskScores(db, cfg, b, ref, formula)) {
        const c = cand.get(t.task);
        if (c != null && t.composite != null) ds.push(c - t.composite);
      }
    }
    const n = ds.length;
    if (!n) return null;
    const mean = ds.reduce((x, y) => x + y, 0) / n;
    const se = n > 1 ? Math.sqrt(ds.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1)) / Math.sqrt(n) : null;
    return { mean, se, n };
  }

  // v4: per-strategy scratch state carried across rounds. `population` uses it for the pool; others
  // leave it {}. Rehydrated from the DB on resume so a crashed run's next generation picks up right.
  const ctxState = {};
  const lastPoolSnapshot = [...attempts].reverse().find((a) => a.pool_snapshot);
  if (lastPoolSnapshot && strategy.id === "population") {
    try { ctxState.pool = JSON.parse(lastPoolSnapshot.pool_snapshot); } catch {}
  }

  // How many times a broken-reference candidate is handed BACK to the mutator to fix in-context before the
  // round is abandoned as an error. Each retry re-invokes it on its OWN previous (broken) output with the
  // critic's complaint — so a structural slip becomes feedback it corrects, not a thrown-away round.
  // CLI flag > env > config.json (consistent with the other knobs).
  const criticRetries = Number(arg("--critic-retries", process.env.SKILL_EVAL_CRITIC_RETRIES ?? cfg.criticRetries));

  // Build ONE candidate (mutate → critic-retry → check). Extracted so strategies with multiple
  // candidates per round (branching, population) can invoke it per candidate. Returns { m, refs,
  // candidateDir } where m carries the {ok, summary, reasoning, reason} contract of mutate.js.
  async function buildOne(cand, outDirBase, briefingHint) {
    // Re-render the briefing FOR THIS CANDIDATE (per-candidate strategyHint spliced in so branching's
    // "produce a change different from these siblings" is per-call, not per-round).
    fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), incumbent, incumbentByModel, models, {
      failures: failureEvidence(incumbentByModel), formula, strategyHint: briefingHint,
      meta: db.runById(runId)?.meta_md ?? null,
    }));
    let candidateDir = outDirBase;
    let base = genomeDir(cand.parentHash);
    const refDirs = (cand.refHashes ?? []).map((h) => genomeDir(h));
    let feedback = null;
    let m, refs;
    for (let attempt = 0; ; attempt++) {
      m = await mutate(base, candidateDir, { historyFile: BRIEFING_FILE, model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs, feedback, refs: refDirs });
      if (!m.ok) break;
      refs = checkReferences(candidateDir);
      if (refs.ok || attempt >= criticRetries) break;
      const why = refs.broken.map((b) => `${b.kind} → ${b.ref} (in ${b.file})`).join("; ");
      console.log(`  broken reference — asking the mutator to fix in-context (try ${attempt + 1}/${criticRetries}): ${why}`);
      feedback =
        `Your previous edit left ${refs.broken.length} broken reference(s): ${why}. The files in your working ` +
        `directory ARE that previous attempt — fix EVERY broken reference (point it at a real file, or remove the ` +
        `pointer) while keeping your intended improvement. Never leave a pointer to a file that does not exist.`;
      base = candidateDir;
      candidateDir = `${outDirBase}.fix${attempt + 1}`;
    }
    return { m, refs, candidateDir };
  }

  // Meta-skill distillation (pipeline §3): hand the FULL attempt log to an agent (same mutator model —
  // distillation is optimizer-side work) and store the distilled lessons on the run row, where every
  // subsequent briefing — including all of a branching/population round's siblings — inherits them.
  // Best-effort by design: a failed distillation logs and moves on; the previous lessons stay in force.
  async function distillMeta(round) {
    try {
      fs.mkdirSync(WORK_DIR, { recursive: true });
      const historyFile = path.join(WORK_DIR, `distill-r${round}.history.md`);
      const outFile = path.join(WORK_DIR, `distill-r${round}.meta.md`);
      fs.writeFileSync(historyFile, renderHistoryForDistill(db.attemptsFor(runId)));
      const res = await distill(historyFile, outFile, { model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs });
      if (res.ok) {
        db.setRunMeta(runId, res.text, round);
        console.log(`  meta skill re-distilled at round ${round} (${res.text.length} chars) — future briefings carry it`);
      } else {
        console.log(`  meta distillation skipped: ${res.reason}`);
      }
    } catch (e) {
      console.log(`  meta distillation skipped: ${e.message}`);
    }
  }

  // The cap is DYNAMIC: the loop condition re-reads rounds_target every iteration, so "Add rounds" (which
  // raises the cap server-side) extends a RUNNING loop with no new process. Falls back to the --rounds arg
  // for legacy/CLI runs with no stored cap.
  for (let r = startRound; r <= (db.roundsTarget(runId) ?? rounds); r++) {
    // Strategy decides what to mutate this round (greedy: 1 candidate; branching: K; population: M
    // rank-picked from pool with per-child crossover). All strategies see the same ctx shape.
    const ctx = {
      round: r, incumbent, incumbentByModel, refByModel, formula, models, minImprovement, gateZ,
      attempts: db.attemptsFor(runId), strategyOpts, state: ctxState, db,
    };
    const plan = strategy.planRound(ctx);
    const isMulti = plan.candidates.length > 1;
    const results = [];
    const rSummaries = [];  // running list for branching-style diversity

    for (let i = 0; i < plan.candidates.length; i++) {
      const cand = plan.candidates[i];
      const outDir = path.join(WORK_DIR, isMulti ? `round-${r}.c${i}` : `round-${r}`);
      // Splice prior sibling summaries into this candidate's hint — the "diversity without temperature"
      // trick: even a temperature-locked mutator will diversify when it can SEE what it just tried.
      let hint = cand.briefingHint;
      if (isMulti && i > 0 && rSummaries.length) {
        hint = (hint ?? "") + "\n\nSiblings this round so far:\n" + rSummaries.map((s, j) => `  ${j + 1}. ${s}`).join("\n");
      }
      const label = isMulti ? `round ${r}.c${i}` : `round ${r}`;
      const built = await buildOne(cand, outDir, hint);
      const m = built.m;

      if (!m.ok) {
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `mutate failed: ${m.reason}`, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: ERROR — mutate failed (${m.reason})`);
        results.push({ ok: false });
        continue;
      }
      if (!built.refs.ok) {
        const why = built.refs.broken.map((b) => `${b.kind}:${b.ref}`).join("; ");
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `broken reference (unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"}): ${why}`, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: ERROR — broken reference unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"} (${why})`);
        results.push({ ok: false });
        continue;
      }
      const committed = commitGenome(built.candidateDir);
      if (committed.hash === cand.parentHash) {
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, scores: incumbent.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change", siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: REJECTED — change was a no-op`);
        results.push({ ok: false });
        continue;
      }
      db.insertGenome(committed.hash, cand.parentHash);
      // Row-first liveness: record before eval so the dashboard animates.
      db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
      if (m.summary) rSummaries.push(m.summary);

      const cs = await scoreAcrossModels(committed.hash, suite, refByModel);
      const s = cs.avg;
      const deltas = {
        eval: s.eval - incumbent.scores.eval,
        cost: s.cost - incumbent.scores.cost,
        steps: s.steps - incumbent.scores.steps,
        composite: s.composite - incumbent.scores.composite,
      };
      // Paired per-task gate statistic (pipeline §2) — the strategies' gateDecision reads .paired.se
      // to derive the noise threshold; the mean equals deltas.composite up to cell imbalance.
      const paired = pairedVsIncumbent(cs.byModel);
      console.log(`\n${label} (${committed.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
      logRound(r, null, cs, deltas);
      if (paired?.se != null && gateZ > 0) {
        console.log(`    paired Δcomposite over ${paired.n} task pair(s): mean ${sd(paired.mean)}  SE ${f4(paired.se)}  → gate threshold ${f4(Math.max(minImprovement, gateZ * paired.se))}`);
      }
      results.push({ ok: true, cand: committed, scored: cs, deltas, paired, m });
    }

    // Strategy decides KEEP/REJECT + which candidate seeds the next round.
    const outcome = strategy.integrateRound({ ...ctx, attempts: db.attemptsFor(runId) }, results);
    // Apply the strategy's keeps and (population) pool snapshot.
    const lastResultIdx = results.length - 1;
    for (const k of outcome.keeps) {
      const res = results[k.index];
      if (!res || !res.ok) continue;
      const snap = k.index === lastResultIdx ? outcome.poolSnapshot : null; // one row per generation
      db.setAttemptOutcome(runId, r, k.index, { scores: res.scored.avg, deltas: res.deltas, accepted: k.kept, poolSnapshot: snap });
    }
    // Update the incumbent from the strategy's chosen winner. For population the winner might be a
    // pool member from a prior generation — resolve its scores via attemptsFor lookup in that case.
    if (outcome.incumbentHash && outcome.incumbentHash !== incumbent.candidateHash) {
      const winnerRes = results.find((r) => r.ok && r.cand?.hash === outcome.incumbentHash);
      if (winnerRes) {
        incumbent = { round: r, candidateHash: winnerRes.cand.hash, scores: winnerRes.scored.avg };
        incumbentByModel = winnerRes.scored.byModel;
      } else {
        // Population fell back to an older pool member — re-derive its scores from the DB.
        const rec = db.attemptsFor(runId).find((a) => a.candidate_hash === outcome.incumbentHash);
        if (rec) incumbent = { round: rec.round, candidateHash: rec.candidate_hash, scores: { eval: rec.eval, cost: rec.cost, steps: rec.steps, composite: rec.composite } };
      }
      console.log(`  KEEP — ${models.length > 1 ? "average " : ""}composite improved${outcome.note ? ` (${outcome.note})` : ""}`);
    } else if (results.some((r) => r.ok)) {
      console.log(`  REJECT — ${models.length > 1 ? "average " : ""}composite did not improve${outcome.note ? ` (${outcome.note})` : ""}`);
    }

    // Periodic meta-skill distillation (pipeline §3) — after the round settles, so the freshest
    // verdict is part of the log the lessons are re-derived from.
    if (distillEvery > 0 && r % distillEvery === 0) await distillMeta(r);
  }

  // Champion. The test suite is NEVER evaluated by the loop — testing is on-demand (the dashboard's
  // "Run test" button / `run.mjs --test-run`), so the mutation spend and the test spend stay separate
  // and a test measurement only happens when you ask for one.
  const champ = incumbent;
  console.log(`\nchampion: round ${champ.round} ${champ.candidateHash.slice(0, 12)}  composite ${f4(champ.scores.composite)} (eval ${f4(champ.scores.eval)}, cost ${f4(champ.scores.cost)}, steps ${f4(champ.scores.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidateHash)}`);
  if (holdout) console.log(`test suite ${holdoutName}: not evaluated — use the dashboard's "Run test" (or run.mjs --test-run ${runId} --suite ${holdoutArg}) to measure the champion on it.`);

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
