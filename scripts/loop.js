// The optimization loop: greedy hill-climb with a memory of failures, driving the mutator's OWN
// stateless evaluator (scripts/eval/evaluate.js) — no skill-eval at runtime (design v2).
//
//   round 0 : evaluate the seed on EVERY selected eval model; each model's cost/steps become that
//             model's normalization reference.
//   round r : a single agent (seeing the full change history + the per-model incumbent scores) makes
//             ONE change -> a candidate genome. Reject if it breaks a reference (cheap, no eval).
//             Otherwise evaluate it under EVERY selected model on the held-out VALIDATION suite.
//             Validation ranks/gates every candidate; only selected candidates are then evaluated on
//             TRAINING to produce the mutator's evidence + the headline curve. The composite is
//             AVERAGED across the models (composite_m = eval_m - wCost·cost_m/seedCost_m -
//             wSteps·steps_m/seedSteps_m, normalized per model). KEEP unless the AVERAGE composite is
//             DECISIVELY worse — the lenient gate threshold is minImprovement − t(df)·SE of the PAIRED
//             per-task composite deltas vs the incumbent (pipeline §2 flipped lenient July 2026,
//             pooled July 2026: SE is a run-pooled robust estimate and t(df) converges to gateZ as
//             pooled df accumulate), evaluated on the VALIDATION suite — so a statistical tie is kept
//             and only a change clearly below the incumbent is REJECTED. A rejected change is discarded and logged; the next round
//             mutates the LAST KEPT incumbent again. Test is never auto-run — it's measured on demand
//             (dashboard "Run test").
//
// THREE-WAY SPLIT (the only supported eval layout): --suite (train) is what the mutator sees and
// improves on; --val (validation, REQUIRED, distinct from train) is what ranks candidates and gates
// KEEP/REJECT; the test suite is report-only for the user, never auto-run. Selection never reads
// train; the mutator never sees per-task validation detail (only the Δcomposite scalar in its notes).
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
//   node scripts/loop.js [--skill-dir <seed>] --suite <name> --val <name> [--holdout <name>]
//        [--rounds N] [--models a,b,c | --model <id>] [--mutator-model <id>] [--replicates N]
//        [--sandbox none|omnigent] [--keep]
//        [--w-cost N] [--w-steps N] [--min-improvement N] [--gate-z N]   (composite-gate weights + noise gate — override config.score)
//        [--max-turns N] [--concurrency N] [--critic-retries N] [--meta-skill-every N]   (execution — override config defaults)
//        [--solve | --no-solve] [--solve-attempts N] [--solve-min-score X]   (solve phase — auto: on for --real)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DATA_DIR, DB_PATH, EVALS_DIR, WORK_DIR, BRIEFING_FILE } from "./config.js";
import { openDb, WORK_LEASE_NAME, WORK_LEASE_TTL_MS } from "./db.js";
import { makeLauncher } from "./sandbox/index.js";
import { loadSuite } from "./eval/suite.js";
import { makeEvaluator, EvalIncompleteError } from "./evaluator.js";
import { reapOrphans, startReapWatchdog } from "./reap.js";
import { jobGuardExe } from "./sandbox/jobguard.js";
import { commitGenome, commitScratchSeed, genomeDir, SCRATCH_DESCRIPTION } from "./genome.js";
import { diffGenomes } from "./diff.js";
import { skillBody, skillDescription } from "./eval/prompts.js";
import { mutate, solveStageName } from "./mutate.js";
import { updateMetaSkill } from "./meta-skill.js";
import { ensureSolved } from "./solve.js";
import { checkReferences } from "./critic.js";
import { controlScores, perTaskScores } from "./score.js";
import { defaultCompositeFrom, canonicalize, activeMetrics, maximizeSentence, proseFor, METRICS, validate as validateFormula } from "./formulas.js";
import { getStrategy, DEFAULT_STRATEGY, validateStrategyOptions } from "./strategies/index.js";
import { buildAgentFingerprint, mutatorAgentFingerprint, evaluatorProtocolHash, optimizerProtocolHash, suiteContentHash, stableJson, sha256 } from "./identity.js";
import { championAttempt, birthAttempt } from "./champion.js";
import { pooledPaired, tMultiplier } from "./strategies/noise.js";
import { validateLoadedSuite } from "./suite-contract.js";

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
  const loaded = validateLoadedSuite(loadSuite(abs), abs);
  return { dir: abs, contentHash: suiteContentHash(abs), ...loaded };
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
export function deriveRunId({ suite, val, holdout, models, replicates, weights, seedHash, nonce, strategy, strategyOpts, formula, defaultFormula, execution }) {
  const identity = { suite, holdout, models: [...models].sort(), replicates, weights, seedHash };
  // Folded in only when present, like nonce/strategy below, so every existing (no-val) run id is unchanged.
  if (val) identity.val = val;
  if (nonce) identity.nonce = nonce;
  // v4: fold strategy + formula in only when non-default so every existing greedy-composite run keeps
  // its exact id (and its resume path). `defaultFormula` is passed by the caller so the "same shape as
  // today" check is done here, not at call sites.
  if (strategy && strategy !== DEFAULT_STRATEGY) identity.strategy = strategy;
  if (strategyOpts && Object.keys(strategyOpts).length) identity.strategyOpts = JSON.parse(stableJson(strategyOpts));
  if (formula && defaultFormula && canonicalize(formula) !== canonicalize(defaultFormula)) identity.formula = canonicalize(formula);
  // v5 execution contract. Supplying it opts callers into content-addressed suites and freezes every
  // setting that can change search decisions or measurements. Older unit callers may omit it.
  if (execution) identity.execution = JSON.parse(stableJson(execution));
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

// How many of the most recent attempts the briefing lists in the "Recent rounds" section (verdict,
// summary, deltas, note only). The full attempt log lives in ../history/ledger.md and each round's
// diff in ../history/round-K.diff, both staged read-only beside the working directory — the briefing
// is a pull-based projection now, so it carries only these anchors and points at the files for detail.
const RECENT_ATTEMPTS = 5;

// Validation decides which candidates are worth the training spend. Strategies return one keep entry
// per validation-scored candidate; entries marked `kept` need train scores/evidence, and a strategy
// can mark an entry `train: true` to buy train evidence for a rejected candidate too (greedy does —
// its serial lineage learns from the delta; branching/population don't, their rejects leave the
// line). Exported as a small policy seam so the contract is directly testable without real cells.
export function trainingSelections(outcome, results) {
  return (outcome?.keeps ?? [])
    .filter((k) => k.kept || k.train)
    .map((k) => ({ ...k, result: results[k.index] }))
    .filter(({ result }) => result?.ok && !result.displayScored && !result.trainingError);
}

// Per-metric deltas a − b over {eval, cost, steps, composite}. Null-safe: a metric missing on either
// side yields null, never `x − null` (which JS coerces to x — a candidate whose composite failed to
// land would otherwise present the gate with Δcomposite = −incumbent, a number that can clear it).
export function scoreDeltas(a, b) {
  const d = (k) => (a?.[k] == null || b?.[k] == null ? null : a[k] - b[k]);
  return { eval: d("eval"), cost: d("cost"), steps: d("steps"), composite: d("composite") };
}

// Branching/population write several sibling rows before integrating the generation. If the process
// dies after one or more candidates were committed, the newest generation contains unsettled rows.
// Resume that same generation; greedy intentionally retains its historical "crash consumes a round"
// policy. Exported so the recovery boundary is directly testable.
export function recoverableGeneration(attempts, strategyId) {
  if (strategyId === "greedy" || !attempts?.length) return null;
  const round = attempts.reduce((m, a) => Math.max(m, a.round ?? 0), 0);
  if (round <= 0) return null;
  const rows = attempts.filter((a) => a.round === round);
  return rows.some((a) => a.accepted == null) ? { round, rows } : null;
}

// Solve-phase demonstration budgets in the briefing: full evidence blobs (≤ SOLVE_EVIDENCE_MAX_CHARS
// each, excerpt.js) inline for the SOLVE_EVIDENCE_TASKS tasks the incumbent loses the most points on;
// every other task keeps a one-line ../solve/ pointer to the transcript copy mutate.js stages into
// the container (never a path outside it — containment). The hard section cap bounds the briefing
// even if the per-blob caps drift.
const SOLVE_EVIDENCE_TASKS = 5;
const SOLVE_SECTION_MAX_CHARS = 40000;

// The mutator agent's briefing — the run-scoped projection of the change history (design §5: the agent
// is handed THIS rendered file, never the DB). Reads db.attemptsFor(runId), so it sees only its own run.
// With multiple eval models the agent gets the AVERAGE (the optimization target) AND a SEPARATE report
// per model for the incumbent, so it can target changes that hold across models. `failures` (per-task
// composite/eval/cost/steps + per-test means of the incumbent's train eval, worst composite first)
// points the agent at where composite is actually lost — failed tests or expensive rollouts alike.
export function renderForAgent(attempts, incumbent, incumbentByModel, models, { failures = null, formula = null, strategyHint = null, meta = null, gatedOnValidation = false, solve = null, mutatorModel = null, subjectIsParent = false, refEvidence = null, goal = null, description = null, authorFromScratch = false } = {}) {
  // 'mutating' placeholders (the row-first card the loop opens while a candidate is being written)
  // are dashboard state, not history — without this filter the agent would read its own (or a
  // sibling's) in-progress marker as a summaryless REJECTED round.
  attempts = attempts.filter((e) => e.candidate_hash || e.note !== "mutating");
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
  // The distillation frame: the skill is a carrier of METHOD from the strong mutator to the weaker
  // eval model — not just a text the optimizer nudges for points.
  const distillFrame = (who) =>
    `The skill is the ONLY artifact that ships: your job is to DISTILL a working solving method into it — ` +
    `concrete steps, decision rules, and checks — so ${who} can follow that method on unseen tasks of this kind.`;
  // # Objective — the skill's END GOAL, nothing else (user decision 2026-07-09): the user-written
  // goal.md verbatim when present, else a sentence built from the skill's own frontmatter
  // description. Run mechanics (formula, gate, models) are info, not objective — they live in the
  // Scoring section below. When goal.md is present it also REPLACES the tail's generic generality
  // sentence — the anchor should cost tokens once.
  L.push("# Objective");
  if (goal) L.push(goal);
  else if (description) L.push(`Make an effective, efficient skill for: ${description}`);
  else L.push("Make an effective, efficient skill for this kind of task (see the evidence below).");
  // Run mechanics in one info section: which model(s) score the skill, what the formula rewards,
  // the distillation frame (skipped for the authoring round — kept lean by user decision), the
  // lenient KEEP/REJECT gate, and — because the mutator only ever sees validation AGGREGATES in
  // each change's note (per-metric deltas, never per-task) — the train-vs-validation split. The
  // note's delta list is DERIVED from the formula (like every score line here): only metrics the
  // composite actually reads are named. No canned rejection diagnoses — the why belongs to the
  // attempt's evidence, not this paragraph.
  L.push("");
  L.push("# Scoring and the KEEP/REJECT gate");
  L.push(
    (multi
      ? `The skill is scored by ${models.length} eval models (${models.join(", ")}), weighted equally. `
      : `The skill is scored by the eval model (${models[0]}). `) +
      `${priority} ` +
      (authorFromScratch ? "" : `${distillFrame(multi ? "the eval models" : `the eval model (${models[0]})`)} `) +
      (multi
        ? `The KEEP/REJECT gate is the AVERAGE composite across the models: a change is kept unless that ` +
          `average is DECISIVELY worse than the incumbent; ties are kept (a "within noise" note means a ` +
          `tie, not a proven win). A change that helps one model but clearly hurts another may still be ` +
          `rejected. Prefer improvements that hold across ALL models.`
        : `A change is KEPT unless the composite is DECISIVELY worse than the incumbent; ties are kept (a "within noise" note means a tie, not a proven win). Aim for clear improvements.`)
  );
  if (gatedOnValidation) {
    const noteDeltas = ["composite", ...METRICS.filter((m) => activeSet.has(m))].map((m) => `Δ${m}`).join(", ");
    L.push("");
    L.push(
      "The per-task evidence and train deltas below come only from validation-selected skills; use them " +
        "to see WHERE points are lost and what to fix. KEEP/REJECT is decided first on a SEPARATE held-out " +
        "VALIDATION suite you never see per-task. Each change's note records how validation moved " +
        `(${noteDeltas}) — how much, never which tasks. Prefer changes that encode transferable ` +
        "METHOD and KNOWLEDGE — the reasoning steps, rules, and checks a competent solve demonstrates — " +
        "over ones that pattern-match the exact training cases. Memorized per-task answers, task-specific " +
        "constants, and \"if this exact input then that output\" rules do not carry to validation; a " +
        "general method does."
    );
  }
  // strategyHint (e.g. branching's per-candidate "produce a change different from these siblings")
  // rides directly under the objective — it is per-candidate policy, not global instruction.
  if (strategyHint) {
    L.push("");
    L.push("# This round");
    L.push(strategyHint);
  }
  // The meta skill (pipeline §3): cross-round lessons about which KINDS of edits get
  // kept/rejected on this suite, re-derived from the full attempt log every metaSkillEvery rounds.
  // Optimizer-side memory only — it never ships with the skill.
  if (meta) {
    L.push("");
    L.push("# Meta skill — lessons from this run (what kinds of edits work on this suite)");
    L.push(meta.trim());
  }
  // Expert demonstrations (the solve phase, scripts/solve.js): the mutator model's OWN graded
  // rollouts on the train tasks. Inline blobs are prioritized by where the incumbent loses the most
  // points (worst failures first — that's where a demonstration is worth the chars); every task
  // always gets a ../solve/ pointer to the read-only copy mutate.js stages into the container,
  // which the agent can Read on demand (solveStageName keeps the two sides' names in lockstep).
  if (solve?.length) {
    const meanByTask = new Map((failures ?? []).map((t) => [t.task, t.mean]));
    const rank = new Map((failures ?? []).map((t, i) => [t.task, i]));
    const ordered = [...solve].sort((a, b) => (rank.get(a.task) ?? Infinity) - (rank.get(b.task) ?? Infinity));
    L.push("");
    L.push("# Expert demonstrations — YOUR OWN solutions to the training tasks");
    L.push(
      `Before mutation began, you (${mutatorModel ?? "the mutator model"}) solved these training tasks yourself — ` +
        `bare, with NO skill — graded by the SAME graders that score the eval model. Study HOW you solved each ` +
        `task: the decision rules, the order of operations, the checks, the pitfalls you avoided. Then encode that ` +
        `METHOD into the skill, in steps concrete enough for the eval model to execute. Where the eval model fails ` +
        `a task you solved, contrast its rollout (failure evidence below) with your demonstration: what must the ` +
        `skill say so the eval model does what you did?`
    );
    L.push("");
    L.push("Full transcripts (including your complete thinking) are staged READ-ONLY beside your working directory — Read ../solve/<file> when an excerpt below is not enough:");
    for (const s of ordered) {
      L.push(`- task ${s.task}: ${s.transcript_path ? `../solve/${solveStageName(s.task)}` : "(no transcript)"}  (best attempt ${s.attempt}, score ${f4(s.score)})`);
    }
    let used = 0;
    for (const s of ordered.slice(0, SOLVE_EVIDENCE_TASKS)) {
      if (!s.evidence || used + s.evidence.length > SOLVE_SECTION_MAX_CHARS) continue;
      used += s.evidence.length;
      const im = meanByTask.get(s.task);
      L.push("");
      L.push(`## task ${s.task} — your solve scored ${f4(s.score)}${im != null ? ` · the eval model currently averages ${f4(im)}` : ""}`);
      L.push("````");
      L.push(s.evidence);
      L.push("````");
    }
  }
  if (incumbent) {
    L.push("");
    // subjectIsParent (population): the scores/evidence describe the POOL PARENT this candidate
    // mutates, not the run leader — diagnosing the leader while editing another genome is useless.
    L.push(subjectIsParent
      ? `# Current skill scores (the pool parent you are mutating — created round ${incumbent.round}; NOT the pool leader)`
      : `# Current skill scores (incumbent — round ${incumbent.round})`);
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
  // Failure evidence: where the INCUMBENT loses composite, and on which grader tests — so the agent
  // can target actual losses instead of guessing. Ranked worst-composite first (failureEvidence): a
  // task can lose composite through failed tests OR through cost/steps at full marks, so expensive
  // full-score tasks stay visible and an eval-saturated incumbent visibly redirects effort to
  // cost/steps.
  if (failures?.length) {
    const who = subjectIsParent ? "the skill you are mutating" : "the incumbent";
    L.push("");
    L.push(`# ${subjectIsParent ? "Failure evidence for the skill you are mutating" : "Incumbent failure evidence"} (training suite, worst composite first)`);
    L.push(`Per-task scores for ${who} (averaged across replicates${multi ? " and models" : ""}). A task can lose composite by failing tests or by costing too much even at full marks:`);
    for (const t of failures.slice(0, 8)) {
      const parts = [];
      if (t.scores?.composite != null) parts.push(`composite ${f4(t.scores.composite)}`);
      parts.push(`eval ${f4(t.scores?.eval ?? t.mean)}`);
      if (hasCost && t.scores?.cost != null) parts.push(`cost ${f4(t.scores.cost)}`);
      if (hasSteps && t.scores?.steps != null) parts.push(`steps ${f4(t.scores.steps)}`);
      const tests = t.failing.length
        ? `failing tests: ${t.failing.slice(0, 6).map((x) => `${x.name} ${f4(x.mean)}`).join(", ")}`
        : "all tests pass";
      L.push(`- task ${t.task}: ${parts.join(", ")} — ${tests}`);
    }
  }
  // Crossover merge parents (population): each read-only second parent's OWN evaluation — scores and
  // per-task pass/fail tables (no transcripts; its files are in the MERGE directory named in the
  // instructions) — so the mutator decides what to TAKE from each parent instead of merging blind.
  if (refEvidence?.length) {
    for (const re of refEvidence) {
      L.push("");
      L.push(`# Merge parent ${re.hash.slice(0, 12)} — its own evaluation (the read-only second parent)`);
      const sparts = [];
      if (hasEval) sparts.push(`eval ${f4(re.scores.eval)}`);
      if (hasCost) sparts.push(`cost ${f4(re.scores.cost)}`);
      if (hasSteps) sparts.push(`steps ${f4(re.scores.steps)}`);
      sparts.push(`composite ${f4(re.scores.composite)}`);
      L.push(`Scores: ${sparts.join(", ")}.`);
      const rLosing = (re.failures ?? []).filter((t) => t.failing.length);
      const rPerfect = (re.failures ?? []).filter((t) => !t.failing.length);
      if (rLosing.length) {
        L.push("Where it loses points:");
        for (const t of rLosing.slice(0, 8)) L.push(`- task ${t.task} (mean ${f4(t.mean)}) — failing tests: ${t.failing.slice(0, 6).map((x) => `${x.name} ${f4(x.mean)}`).join(", ")}`);
      }
      if (rPerfect.length) L.push(`Tasks it already solves at full score: ${rPerfect.map((t) => t.task).join(", ")}.`);
      L.push("Compare with the evidence above: keep what your primary parent does right, and import what this parent does better.");
    }
  }
  // Recent rounds: a short tail of the attempt log so the agent has the last few moves at a glance.
  // Only summary/delta/note — no reasoning, no diffs. The full log and per-round diffs are staged as
  // read-only files (see the "On demand" section) so the briefing stays small.
  const recent = attempts.slice(-RECENT_ATTEMPTS);
  L.push("");
  L.push(`# Recent rounds (last ${recent.length} of ${attempts.length} — full log: ../history/ledger.md, per-round diffs: ../history/round-K.diff)`);
  if (!attempts.length) L.push("(none yet)");
  for (const e of recent) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round} — ${verdict}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.d_composite != null) {
      const parts = [];
      if (hasEval) parts.push(`eval ${sd(e.d_eval)}`);
      if (hasCost) parts.push(`cost ${sd(e.d_cost)}`);
      if (hasSteps) parts.push(`steps ${sd(e.d_steps)}`);
      parts.push(`composite ${sd(e.d_composite)}`);
      L.push(`delta vs incumbent (${multi ? "averaged across models" : "composite"}): ${parts.join(", ")}`);
    } else if (e.round > 0 && e.candidate_hash && !e.accepted) {
      L.push("train: not evaluated for this attempt — the validation note below is its only score");
    }
    if (e.note) L.push(`note: ${e.note}`);
  }
  // Pull files: the bulky material lives read-only beside the working directory. The agent reads only
  // what it needs, triggered by what it is about to do.
  L.push("");
  L.push("# On demand (read-only, beside your working directory)");
  L.push(`- ${multi ? "../evidence/current/<model>/<task>-rep<i>.md" : "../evidence/current/<task>-rep<i>.md"} — every rollout of the current skill, all tasks and replicates.`);
  L.push("- ../evidence/attempts/round-K/ — the rollouts of each trained past attempt.");
  L.push("- ../history/ledger.md — every attempt: verdict, summary, reasoning, deltas, note.");
  L.push("- ../history/round-K.diff — exactly what round K changed.");
  L.push("- ../tasks/<id>.md — the full training task statements.");
  L.push("");
  L.push(
    (authorFromScratch
      ? "Create the initial skill. You have "
      : "Make ONE coherent, focused change to the skill that you expect to raise the composite score " +
        "(a new file plus the reference that wires it in counts as one change). You have ") +
      "full file authority in your working directory: EDIT files, ADD new files, DELETE files, and create " +
      "subdirectories — splitting into multiple files is welcome where it helps the eval model. SKILL.md is the entry point the eval model " +
      "always sees; every other file must be reachable from SKILL.md through a chain of references " +
      "(`./skill/<path>` mentions or markdown links; chains through other .md files count). An unreferenced " +
      "(orphan) file, a pointer to a missing file, or a top-level file/dir named `eval`, `skill-building`, " +
      "`.git`, or `node_modules` (reserved — silently stripped from the committed skill) fails a deterministic " +
      "check and costs you a retry. " +
      (goal
        ? "Keep every change true to the objective above — general and portable, never an adapter " +
          "for this eval harness."
        : "Keep the skill GENERAL — a portable method for this kind of task, not an adapter for this eval " +
          "harness: never reference the harness's file names (the tasks above name their input files and " +
          "output paths — those come from the task prompt at eval time, not from the skill), its file " +
          "formats, the benchmark's name, or grading conditions, in any skill file or bundled script.")
  );
  return L.join("\n");
}

// The meta-skill update's input (pipeline §3): the FULL attempt log, compact — summaries/reasonings/
// verdicts/deltas, no diffs. Unlike the briefing (which shows only the recent tail), the update always
// sees every attempt: the lessons are re-derived from scratch each time, so a wrong lesson cannot
// outlive the next update.
function renderHistoryForMeta(attempts, formula = null) {
  // Same guard as renderForAgent: in-progress 'mutating' placeholders are not attempts.
  attempts = attempts.filter((e) => e.candidate_hash || e.note !== "mutating");
  // Delta lines name only the metrics the run's formula reads (same rule as every briefing score
  // line); with no formula (legacy callers) all three raw metrics render.
  const active = formula ? activeMetrics(formula) : new Set(METRICS);
  const L = ["# Full attempt log (every round, oldest first)"];
  for (const e of attempts) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round}${e.sequence ? `.${e.sequence}` : ""} — ${verdict}${e.strategy_role ? ` (${e.strategy_role})` : ""}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null) {
      const dv = { eval: e.d_eval, cost: e.d_cost, steps: e.d_steps };
      const parts = METRICS.filter((m) => active.has(m)).map((m) => `${m} ${sd(dv[m])}`);
      parts.push(`composite ${sd(e.d_composite)}`);
      L.push(`delta vs incumbent: ${parts.join(", ")}`);
    } else if (e.round > 0 && e.candidate_hash && !e.accepted) {
      L.push("train: not evaluated for this attempt — the validation note below is its only score");
    }
    if (e.note) L.push(`note: ${e.note}`);
  }
  return L.join("\n");
}

// The ambient container material the loop stages beside the writable skill/ (mutate.js writes each
// spec read-only): evidence/ rollouts, the history/ ledger + per-round diffs, and the tasks/
// statements. renderForAgent's "On demand" section points the mutator at exactly these paths; this
// makes them real. Pure over the DB — every read is a content-addressed cache hit, no eval spend —
// and best-effort per slice: a missing genome dir or an untrained attempt drops that evidence, never
// the round. `basis` is buildOne's evidenceBasis; basis.byModel[m].evalId is the TRAIN eval of the
// genome THIS candidate mutates. Exported so the staging rules are testable without a full run.
// `evalFingerprint` (the run's train-suite cache fingerprint) pins past-attempt evidence to the
// evaluations THIS run's contract produced — the store is shared, so without it the newest eval of
// the same genome/suite/model (another run's, under other maxTurns/timeouts/evaluator code) wins.
// Omitted (undefined) → no filter, the legacy behavior.
export function assembleStagedFiles({ db, suite, runId, basis, models, replicates, formula = null, evalFingerprint = undefined }) {
  const staged = [];
  const multi = models.length > 1;
  // Evidence filename: the <model>/<task>-rep<i> rule the briefing documents — a model subdir only on
  // multi-model runs, so single-model containers stay flat.
  const evName = (task, replicate, model) => `${multi ? `${model}/` : ""}${task}-rep${replicate}.md`;
  // round-K, or round-K.<seq> for a branching/population sub-candidate (sequence 0 = the sole greedy
  // candidate → no suffix) — the SAME "round K.S" labels the ledger uses, so a ledger entry maps
  // straight to its diff and evidence dir. Shared by evidence/attempts/ and history/round-K.diff.
  const label = (e) => `round-${e.round}${e.sequence > 0 ? `.${e.sequence}` : ""}`;

  // tasks/<id>.md — the full training task statements (task ids already name on-disk dirs, used as-is).
  try {
    for (const t of suite.tasks ?? []) {
      if (t?.id == null) continue;
      staged.push({ rel: `tasks/${t.id}.md`, content: String(t.prompt ?? "") });
    }
  } catch {}

  // evidence/current/ — every rollout of the genome this candidate mutates, all tasks and replicates.
  try {
    for (const m of models) {
      const evalId = basis?.byModel?.[m]?.evalId;
      if (!evalId) continue;
      for (const row of db.excerptsFor(evalId)) {
        staged.push({ rel: `evidence/current/${evName(row.task, row.replicate, m)}`, content: row.excerpt ?? "" });
      }
    }
  } catch {}

  // evidence/attempts/round-K/ — the rollouts of each PAST attempt that was train-evaluated. An
  // attempt with no train eval (a branching loser, an old reject) simply has no directory. Skip the
  // in-progress 'mutating' placeholder exactly as renderForAgent does.
  try {
    for (const e of db.attemptsFor(runId).filter((a) => a.candidate_hash || a.note !== "mutating")) {
      if (!e.candidate_hash) continue;
      for (const m of models) {
        let ev = null;
        try { ev = db.evaluationFor({ genomeHash: e.candidate_hash, model: m, replicates, suiteId: suite.suiteId, split: suite.split, evalFingerprint }); } catch {}
        if (!ev) continue;
        try {
          for (const row of db.excerptsFor(ev.id)) {
            staged.push({ rel: `evidence/attempts/${label(e)}/${evName(row.task, row.replicate, m)}`, content: row.excerpt ?? "" });
          }
        } catch {}
      }
    }
  } catch {}

  // history/ledger.md — the full compact attempt log (the same render the meta-skill update sees).
  try {
    staged.push({ rel: "history/ledger.md", content: renderHistoryForMeta(db.attemptsFor(runId), formula) });
  } catch {}

  // history/round-K.diff — exactly what each attempt changed. Per-attempt best-effort: a pruned or odd
  // genome dir yields "" (skipped), never a failed round.
  try {
    for (const e of db.attemptsFor(runId)) {
      if (!e.candidate_hash || !e.parent_hash || e.note === "no change") continue;
      try {
        const d = diffGenomes(genomeDir(e.parent_hash), genomeDir(e.candidate_hash), { maxLines: 400 });
        if (d) staged.push({ rel: `history/${label(e)}.diff`, content: d });
      } catch {}
    }
  } catch {}

  return staged;
}

export async function runLoop() {
  const cfg = loadConfig();
  const skillDir = path.resolve(arg("--skill-dir", path.join(ROOT, "demo", "seed-skill-clean")));
  const suiteArg = arg("--suite");
  const valArg = arg("--val");
  const holdoutArg = arg("--holdout");
  if (!suiteArg || !valArg) {
    console.error("Usage: node scripts/loop.js [--skill-dir <seed>] [--scratch] --suite <name> --val <name> [--holdout <name>] [--rounds N] [--models a,b,c | --model <id>] [--mutator-model <id>] [--replicates N] [--sandbox none|omnigent] [--keep] [--w-cost N] [--w-steps N] [--min-improvement N] [--gate-z N] [--max-turns N] [--concurrency N] [--build-timeout-ms N] [--build-heartbeat-ms N] [--critic-retries N] [--meta-skill-every N] [--solve|--no-solve] [--solve-attempts N] [--solve-min-score X]");
    if (suiteArg) console.error("three-way split: --val is required — train (--suite) is the mutator's evidence, validation (--val) ranks candidates and gates KEEP/REJECT, test is on-demand only.");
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
  // Scratch mode: seed the run with a frontmatter-only stub SKILL.md (empty body) instead of the
  // skill dir's content — the mutator authors the skill from round 1, so ALL lift is attributable
  // to mutation. --skill-dir still matters: it names the stub (frontmatter name) and is where
  // skill-building/goal.md is read from. Scratch wins over every floor flag/config below: with an
  // empty seed, round 0's skill eval IS the no-skill baseline, so control cells would measure the
  // same thing twice.
  const scratch = hasArg("--scratch");
  // No-skill floor (design v3 §4): ON by default (cfg.floor defaults true). Round 0 also evaluates the seed
  // with the `control` condition (no skill) per model — a genome-independent reference the dashboard draws
  // as a flat line. Report-only: the optimized eval is unchanged (score.js reads only the skill cells), so
  // the floor is NOT part of the run identity (deriveRunId) — turning it on over an existing (skill-only)
  // run tops up the seed's control cells (ensureEvaluated below) rather than forking a new run. --no-floor
  // disables it for this run; --floor forces it on regardless of config.
  const floor = scratch ? false : (hasArg("--no-floor") ? false : (hasArg("--floor") || cfg.floor === true));
  const sandboxMode = arg("--sandbox", cfg.sandbox);
  // Optional fresh-run nonce (see deriveRunId). The "New run" launcher injects one; absent for plain CLI
  // runs so their identity-based resume keeps working.
  const runNonce = arg("--run-nonce");
  const expectedResumeRunId = arg("--resume-run-id");
  // Composite-gate weights + execution knobs: CLI flags (the launcher's "advanced" fields) override the
  // config.json defaults. wCost/wSteps are part of the run IDENTITY (deriveRunId) — different weights mean
  // a different optimization, hence a different run — so "Add rounds" replays them via launchJson below.
  const weights = { wCost: Number(arg("--w-cost", cfg.score.wCost)), wSteps: Number(arg("--w-steps", cfg.score.wSteps)) };
  const minImprovement = Number(arg("--min-improvement", cfg.score.minImprovement));
  // Noise calibration for the lenient KEEP gate (pipeline §2): the mean PAIRED per-task composite
  // delta must clear minImprovement − t(df) · SE — ties are kept, only decisive losses rejected.
  // SE/df pool the run's prior-round residuals (valNoisePool + noise.js) and t(df) converges to
  // gateZ as they accumulate. 0 disables (raw minImprovement gate). Like minImprovement, NOT part
  // of the run identity — it tunes acceptance, not what is being optimized.
  const gateZ = Number(arg("--gate-z", cfg.score.gateZ));
  // Meta-skill update cadence (pipeline §3): every N rounds rebuild the run's lessons from the full
  // attempt log into the briefing. 0 = off. (--distill-every is the accepted legacy spelling — never
  // advertise it; "distillation" now names the solve-phase method.)
  const metaSkillEvery = Number(arg("--meta-skill-every", arg("--distill-every", cfg.metaSkillEvery)));
  // The one-time SOLVE phase (scripts/solve.js): the mutator model solves the train tasks itself
  // before round 0; the retained transcripts become standing "expert demonstration" evidence in every
  // briefing. Tri-state: --solve / --no-solve / cfg.solve force it; otherwise AUTO — on for --real
  // runs (a real mutator-model spend has real demonstrations to gain), off for fake runs. Like the
  // no-skill floor it is NOT part of the run identity (deriveRunId): resuming an existing run with
  // solve newly on tops up the solve phase and splices the evidence into subsequent rounds;
  // --no-solve preserves old behavior, --run-nonce forks a clean A/B run.
  const solveEnabled = hasArg("--no-solve") ? false : hasArg("--solve") ? true : (cfg.solve ?? hasArg("--real"));
  const solveAttempts = Number(arg("--solve-attempts", cfg.solveAttempts));
  const solveMinScore = Number(arg("--solve-min-score", cfg.solveMinScore));

  // v4: resolve the strategy + the score formula. Both are optional and default to the greedy /
  // composite pair that reproduces today's behavior byte-for-byte. Precedence for formula:
  // --formula-json (inline) > --formula (file) > cfg.formula > defaultCompositeFrom(cfg.score).
  const strategyId = arg("--strategy", cfg.strategy ?? DEFAULT_STRATEGY);
  const strategy = getStrategy(strategyId);
  if (!strategy) { console.error(`unknown --strategy "${strategyId}" — valid: greedy, branching, population`); process.exit(1); }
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
  const buildTimeoutMs = Number(arg("--build-timeout-ms", process.env.SKILL_EVAL_BUILD_TIMEOUT_MS || cfg.buildTimeoutMs));
  const buildHeartbeatMs = Number(arg("--build-heartbeat-ms", process.env.SKILL_EVAL_BUILD_HEARTBEAT_MS || cfg.buildHeartbeatMs));
  // Per-mutate budget: mutateTimeoutMs = INITIAL grace; mutateHeartbeatMs = the smaller idle timeout that
  // takes over once the mutator's transcript starts streaming, reset on each write (sandbox/watchdog.js).
  // So a streaming mutator runs as long as it makes progress; a silent/stalled one is killed ~heartbeat
  // after its last output instead of waiting out the whole initial budget. CLI flag > env > config.json.
  const mutateTimeoutMs = Number(arg("--mutate-timeout-ms", process.env.SKILL_EVAL_MUTATE_TIMEOUT_MS || cfg.mutateTimeoutMs));
  const mutateHeartbeatMs = Number(arg("--mutate-heartbeat-ms", process.env.SKILL_EVAL_MUTATE_HEARTBEAT_MS || cfg.mutateHeartbeatMs));
  const criticRetries = Number(arg("--critic-retries", process.env.SKILL_EVAL_CRITIC_RETRIES ?? cfg.criticRetries));

  const invalid = (message) => { console.error(`invalid launch: ${message}`); process.exit(1); };
  for (const [name, value, min] of [
    ["rounds", rounds, 0], ["replicates", replicates, 1], ["concurrency", concurrency, 1],
    ["maxTurns", maxTurns, 1], ["criticRetries", criticRetries, 0], ["metaSkillEvery", metaSkillEvery, 0],
    ["solveAttempts", solveAttempts, 1],
  ]) {
    if (!(Number.isInteger(value) && value >= min)) invalid(`${name} must be an integer >= ${min}`);
  }
  for (const [name, value] of [
    ["buildTimeoutMs", buildTimeoutMs], ["buildHeartbeatMs", buildHeartbeatMs],
    ["mutateTimeoutMs", mutateTimeoutMs], ["mutateHeartbeatMs", mutateHeartbeatMs],
  ]) if (!(Number.isFinite(value) && value > 0)) invalid(`${name} must be a finite number > 0`);
  for (const [name, value] of [["wCost", weights.wCost], ["wSteps", weights.wSteps], ["gateZ", gateZ]]) {
    if (!(Number.isFinite(value) && value >= 0)) invalid(`${name} must be a finite number >= 0`);
  }
  if (!Number.isFinite(minImprovement)) invalid("minImprovement must be finite");
  if (!(Number.isFinite(solveMinScore) && solveMinScore >= 0 && solveMinScore <= 1)) invalid("solveMinScore must be in [0, 1]");
  if (typeof mutatorModel !== "string" || !mutatorModel.trim()) invalid("mutatorModel must be non-empty");
  const strategyCheck = validateStrategyOptions(strategy.id, strategyOpts);
  if (!strategyCheck.ok) invalid(strategyCheck.error);
  const formulaCheck = validateFormula(formula);
  if (!formulaCheck.ok) invalid(formulaCheck.error);

  for (const m of models) assertModelPriced(cfg, m);
  const runtimeCfg = { ...cfg, sandbox: sandboxMode, buildTimeoutMs, buildHeartbeatMs };
  const launcher = makeLauncher(runtimeCfg);
  const db = openDb(DB_PATH);
  // --probe-identity: derive-and-report mode (the dashboard's zero-spend resume check). The process
  // runs the exact startup path through deriveRunId — same bytes, fingerprints, and suite resolution
  // as a real resume would see — prints one JSON line and exits before any run state is touched.
  // No work lease (a probe must never contend with, or phantom-block, real work) and no orphan
  // sweep (a probe has no right to kill anything).
  const probeIdentity = hasArg("--probe-identity");
  const leaseOwner = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
  if (!probeIdentity && !db.acquireLease(WORK_LEASE_NAME, { owner: leaseOwner, pid: process.pid, runId: null, kind: "mutation", ttlMs: WORK_LEASE_TTL_MS })) {
    const held = db.activeLease(WORK_LEASE_NAME, WORK_LEASE_TTL_MS);
    console.error(`another worker is active in this data store${held?.run_id ? ` (run ${held.run_id})` : ""}; refusing concurrent mutation/test work`);
    db.close();
    process.exitCode = 1;
    return;
  }
  const leaseTimer = probeIdentity ? null : setInterval(() => { try { db.heartbeatLease(WORK_LEASE_NAME, leaseOwner); } catch {} }, 5000);
  leaseTimer?.unref?.();
  let leaseReleased = false;
  const releaseWorkLease = () => {
    if (leaseReleased) return;
    leaseReleased = true;
    if (leaseTimer) clearInterval(leaseTimer);
    try { db.releaseLease(WORK_LEASE_NAME, leaseOwner); } catch {}
  };
  process.once("exit", releaseWorkLease);
  // Leak containment for the run (the 2026-07-08 commit exhaustion). PRIMARY: every tree the
  // launcher spawns lives in a kill-on-close, commit-capped Job Object (sandbox/jobguard.js) — an
  // orphan cannot outlive its cell and a runaway hits the kernel's cap instantly. Resolving the exe
  // here also pays the one-time compile before any cell spawns. One run-start sweep (reap.js)
  // clears anything that PREDATES this run — guards can't contain the past. FALLBACK: when the
  // guard is unavailable (SKILL_EVAL_JOBGUARD=0, no csc, compile failure) the ~30 s polling
  // watchdog takes over — detection instead of prevention, but never unprotected.
  if (!probeIdentity) {
    reapOrphans();
    if (!jobGuardExe()) startReapWatchdog();
  }
  const suite = resolveSuite(cfg, suiteArg);
  const val = resolveSuite(cfg, valArg);
  const holdout = holdoutArg ? resolveSuite(cfg, holdoutArg) : null;
  // Canonical suite identity = the suite.md `name` (suiteId). For config suites the config key already
  // equals it (so run ids are unchanged); for a skill-eval suite passed by PATH this records a clean
  // suite id the dashboard matches eval rows on. Falls back to the raw arg for legacy (no-suite.md) dirs.
  const suiteName = suite.suiteId ?? suiteArg;
  const valName = val.suiteId ?? valArg;
  const holdoutName = holdout ? (holdout.suiteId ?? holdoutArg) : null;
  if (suite.split !== "train") {
    console.error(`--suite must declare split: train (got ${JSON.stringify(suite.split)})`);
    process.exit(1);
  }
  if (val.split !== "val") {
    console.error(`--val must declare split: val (got ${JSON.stringify(val.split)})`);
    process.exit(1);
  }
  if (holdout && holdout.split !== "test") {
    console.error(`--holdout must declare split: test (got ${JSON.stringify(holdout.split)})`);
    process.exit(1);
  }
  // The split must be a real split: gating on the training suite is exactly what validation exists to
  // prevent (selection would read the mutator's own evidence).
  if (valName === suiteName) {
    console.error(`--val (${valName}) must be a DIFFERENT suite from --suite — validation is the ranking/KEEP gate, train is the mutator's evidence.`);
    process.exit(1);
  }

  fs.mkdirSync(EVALS_DIR, { recursive: true });

  // Live concurrency, same seam as the round cap: the UI's override (runs.concurrency_override, the
  // settings drawer) is re-read before every evaluation, so a change applies at the next evaluation —
  // never mid-eval — and persists for resume. Falls back to the launch --concurrency/config value.
  // (`runId` is declared below; the getter only runs once evaluations start, well after it exists.)
  let concLast = concurrency;
  const liveConcurrency = () => {
    const o = db.concurrencyOverride(runId);
    const eff = Number.isFinite(o) && o >= 1 ? o : concurrency;
    if (eff !== concLast) { console.log(`  concurrency ${concLast} → ${eff} (settings override)`); concLast = eff; }
    return eff;
  };

  // The cached evaluator (evaluator.js — shared with the on-demand test runner): ensureEvaluated
  // cache-hits/resumes per (genome, suite, model, replicates); scoreAcrossModels reduces every selected
  // model's scores to the gate's AVERAGE. `conditions` defaults to skill-only; the round-0 seed-on-train
  // path passes ['skill','control'] when the no-skill floor is on (read back by floorReport).
  const { scoreAcrossModels, fingerprintFor } = makeEvaluator({ db, cfg: runtimeCfg, launcher, models, replicates, concurrency: liveConcurrency, maxTurns, keep, formula });

  // Evidence for the briefing (pipeline §1): per-(task, test) mean scores of a genome's train
  // evaluations (the incumbent, a population child's pool parent, or a crossover merge parent),
  // averaged across the selected models (each weighted equally, like the gate), plus per-task
  // eval/cost/steps/composite (perTaskScores — the same math as the gate's paired statistic). Returns
  // [{ task, mean, scores, failing, passing }] sorted worst-COMPOSITE first — a task can lose composite
  // through failed tests OR through cost/steps at full marks, and the ranking must reflect what actually
  // moves the gate. `failing`/`passing` split the tests at full score (success evidence: what is
  // load-bearing). Full rollout transcripts are staged read-only beside the working directory
  // (../evidence/), so the briefing points at them instead of inlining excerpts.
  function failureEvidence(byModel) {
    const acc = new Map(); // task -> Map(testName -> { sum, n })
    const scoreAcc = new Map(); // task -> { eval, cost, steps, composite: [] } — one entry per model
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
      for (const t of perTaskScores(db, cfg, evalId, refByModel[m] ?? { cost: 1, steps: 1 }, formula)) {
        const s = scoreAcc.get(t.task) ?? scoreAcc.set(t.task, { eval: [], cost: [], steps: [], composite: [] }).get(t.task);
        for (const k of ["eval", "cost", "steps", "composite"]) if (t[k] != null) s[k].push(t[k]);
      }
    }
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    const out = [];
    for (const [task, tests] of acc) {
      const ts = [...tests].map(([name, e]) => ({ name, mean: e.sum / e.n }));
      const mean = ts.reduce((a, x) => a + x.mean, 0) / ts.length;
      const s = scoreAcc.get(task);
      out.push({
        task,
        mean,
        scores: s ? { eval: avg(s.eval), cost: avg(s.cost), steps: avg(s.steps), composite: avg(s.composite) } : null,
        failing: ts.filter((x) => x.mean < 0.999).sort((x, y) => x.mean - y.mean),
        passing: ts.filter((x) => x.mean >= 0.999),
      });
    }
    return out.sort((x, y) => (x.scores?.composite ?? x.mean) - (y.scores?.composite ?? y.mean));
  }

  // The no-skill floor's seed conditions: only the TRAIN suite, only when --floor is on. Control is
  // genome-independent and measured once (at the seed), so it never touches candidate rounds or holdout.
  const seedConditions = (s) => (floor && s === suite ? ["skill", "control"] : ["skill"]);

  // Per-model no-skill floor (control eval/cost/steps) read back from each model's seed train eval — kept
  // SEPARATE per model (no averaging): the console report and the dashboard each draw one floor per model.
  function floorByModel() {
    const out = {};
    for (const m of models) {
      const ev = db.evaluationFor({ genomeHash: seedHash, model: m, replicates, suiteId: suite.suiteId, split: suite.split, evalFingerprint: suiteFingerprints[suiteName] });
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
  console.log(`strategy=${strategy.id}${Object.keys(strategyOpts).length ? ` ${JSON.stringify(strategyOpts)}` : ""}  formula: ${proseFor(formula)}  minImprovement=${minImprovement}  gateZ=${gateZ}${gateZ > 0 ? " (lenient: keep unless below minImprovement − t·SE; SE pooled from the run's paired per-task residuals, t → gateZ as pooled df accumulate)" : ""}${metaSkillEvery > 0 ? `  metaSkillEvery=${metaSkillEvery}` : ""}`);
  console.log(`build budget: initial ${Math.round(buildTimeoutMs / 1000)}s, then heartbeat ${Math.round(buildHeartbeatMs / 1000)}s idle; mutate: initial ${Math.round(mutateTimeoutMs / 1000)}s, heartbeat ${Math.round(mutateHeartbeatMs / 1000)}s idle`);
  console.log(`suite=${suiteName}  validation suite=${valName} (auto-run each round — ranking + the KEEP/REJECT gate)${holdout ? `  test suite=${holdoutName} (NOT auto-run — test on demand from the dashboard)` : ""}${floor ? "  no-skill floor=on (report only)" : ""}`);
  console.log(solveEnabled
    ? `solve phase: ON — ${mutatorModel} solves the train tasks once (≤${solveAttempts} attempts/task; any task best < ${solveMinScore} aborts the run); demonstrations ride every briefing`
    : `solve phase: off (--solve to enable)`);

  // The skill's fixed GOAL (optional, user-written): <skill-dir>/skill-building/goal.md. It rides
  // at the top of every briefing as the mutator's anchor for what the skill IS — the mutator
  // otherwise infers purpose from harness evidence alone and drifts benchmark-specific. It lives
  // inside skill-building/ (snapshot-excluded scaffolding), so it can never enter the genome,
  // ship to the solver, or be edited by the mutator. Read fresh each launch; not part of the run
  // identity (prompt content, like the meta skill).
  let goal = null;
  try {
    const g = fs.readFileSync(path.join(skillDir, "skill-building", "goal.md"), "utf-8").trim();
    if (g) goal = g;
  } catch { /* optional */ }
  if (goal) console.log(`skill goal: ${goal.split("\n")[0]}${goal.includes("\n") ? " …" : ""} (skill-building/goal.md — rides every briefing)`);
  // Objective fallback when there is no goal.md: the skill's own frontmatter description. The
  // scratch stub's placeholder description is NOT a goal — nulled so the briefing falls back to
  // its generic objective line (hit on "Add rounds" replays, where skillDir is the stub genome).
  let skillDesc = null;
  try { skillDesc = skillDescription(skillDir); } catch { /* bare scratch dir without SKILL.md */ }
  if (skillDesc === SCRATCH_DESCRIPTION) skillDesc = null;

  // Round 0: the seed. Each model's seed cost/steps set that model's normalization reference.
  // Scratch mode swaps the seed for the deterministic empty stub (commitScratchSeed) — a different
  // seed hash, so a scratch run never collides with (or resumes as) a normal run on the same skill.
  const seedHash = (scratch ? commitScratchSeed(skillDir) : commitGenome(skillDir)).hash;
  if (scratch) console.log(`scratch mode: seed = empty SKILL.md stub (${seedHash.slice(0, 12)}) — round 0 doubles as the no-skill baseline, floor off; the mutator authors the skill from round 1`);
  if (!probeIdentity) db.insertGenome(seedHash, null);
  const execution = {
    version: 1,
    suiteHash: suite.contentHash,
    valHash: val.contentHash,
    holdoutHash: holdout?.contentHash ?? null,
    mutatorModel,
    sandbox: sandboxMode,
    minImprovement,
    gateZ,
    metaSkillEvery,
    maxTurns,
    concurrency,
    buildTimeoutMs,
    buildHeartbeatMs,
    mutateTimeoutMs,
    mutateHeartbeatMs,
    criticRetries,
    solve: solveEnabled,
    solveAttempts,
    solveMinScore,
    minEvalCompleteness: runtimeCfg.minEvalCompleteness,
    pricingHash: sha256(stableJson(runtimeCfg.pricing)),
    sandboxConfigHash: sha256(stableJson(runtimeCfg.omnigent ?? null)),
    goalHash: goal ? sha256(goal) : null,
    evaluatorProtocolHash: evaluatorProtocolHash(),
    optimizerProtocolHash: optimizerProtocolHash(),
    buildAgentFingerprint: buildAgentFingerprint(),
    mutatorAgentFingerprint: mutatorAgentFingerprint(),
  };
  const runId = deriveRunId({ suite: suiteName, val: valName, holdout: holdoutName, models, replicates, weights, seedHash, nonce: runNonce, strategy: strategy.id, strategyOpts, formula, defaultFormula, execution });
  if (probeIdentity) {
    // One parseable line for the caller: the run id these exact bytes derive. Comparison and policy
    // stay with the caller (server.js resume-identity probe) — this process only reports. Exit 0
    // either way; an early death upstream (bad suite, missing genome) simply yields no JSON line.
    console.log(JSON.stringify({ probeIdentity: { derivedRunId: runId } }));
    db.close();
    return;
  }
  if (expectedResumeRunId && expectedResumeRunId !== runId) {
    console.error(`resume contract changed: expected run ${expectedResumeRunId}, but current suite/config/agent bytes derive ${runId}. Start a new run instead of forking silently.`);
    releaseWorkLease();
    db.close();
    process.exitCode = 1;
    return;
  }
  // The exact spec to replay this run later (the "Add rounds" launcher reads it to resume THIS id with a
  // higher --rounds). Store the original suite/val/holdout ARGS (paths or config names) so resolution —
  // and so the derived suiteId, hence the run id — reproduces identically.
  // v4: launchJson carries strategy + strategyOpts + formula so "Add rounds" reproduces both the
  // search topology and the value function. Only strategy + non-default formula affect the run id
  // (deriveRunId above); strategyOpts always affects it (empty {} folds to nothing).
  const launchJson = JSON.stringify({ real: hasArg("--real"), skillDir, scratch, suite: suiteArg, val: valArg, holdout: holdoutArg, models, replicates, mutatorModel, sandbox: sandboxMode, wCost: weights.wCost, wSteps: weights.wSteps, minImprovement, gateZ, metaSkillEvery, maxTurns, concurrency, buildTimeoutMs, buildHeartbeatMs, mutateTimeoutMs, mutateHeartbeatMs, criticRetries, floor, solve: solveEnabled, solveAttempts, solveMinScore, nonce: runNonce ?? null, strategy: strategy.id, strategyOpts, formula });

  // One mutator/test worker per store, including processes launched outside the dashboard. The
  // heartbeat makes crashes self-healing: a dead owner stops refreshing and another worker can
  // acquire after the short TTL instead of trusting a stale runs.status or process listing.
  db.acquireLease(WORK_LEASE_NAME, { owner: leaseOwner, pid: process.pid, runId, kind: "mutation", ttlMs: WORK_LEASE_TTL_MS });
  console.log(`run-id=${runId}`);

  // A SEED/BASELINE eval that settles below minEvalCompleteness cannot anchor anything — the whole
  // run's refs, gate baseline, and briefing evidence would be built on a survivor-mean (observed:
  // a 5-of-30-cell val eval silently becoming the baseline). Abort loudly; the partial eval stays
  // in the store and resumes (only its failed cells re-run) when the run is relaunched. Candidate
  // rounds get a softer treatment (rejected round) in the round loop below.
  const bailOnPartial = (e) => {
    if (!(e instanceof EvalIncompleteError)) throw e;
    console.error(`\nRUN ABORTED — ${e.message}`);
    console.error(`Relaunching this run resumes the partial evaluation (only unfinished cells re-run).`);
    db.finishRun(runId, "failed");
    releaseWorkLease();
    db.close();
    process.exit(1);
  };

  // A crash mid-mutate leaves that round's 'mutating' placeholder card behind — delete ghosts so
  // resume recomputes startRound as if the row had never existed (the round is simply redone).
  const beforeCleanup = db.attemptsFor(runId);
  const generationRecovery = recoverableGeneration(beforeCleanup, strategy.id);
  db.clearStaleMutating(runId);

  let attempts = db.attemptsFor(runId);
  // Per-model normalization refs (each model's OWN seed cost/steps) — the gate divides each model's
  // cost/steps by its own seed, so a cheap model can't dominate. Derived at runtime from the seed eval
  // (cached in the DB → no extra spend), so they're never persisted on the run row.
  const refByModel = {};
  // The one-time solve phase — runs BEFORE any eval spend on the fresh path (an abort must cost only
  // the solve attempts) and as a cheap DB no-op on resume once complete. On !ok the run is REFUSED:
  // the mutator model could not demonstrate the tasks, so there is nothing worth distilling.
  async function runSolvePhase() {
    if (!solveEnabled) return true;
    const sv = await ensureSolved({ db, cfg: runtimeCfg, launcher, runId, seedHash, suite, mutatorModel, concurrency: liveConcurrency(), maxTurns, solveAttempts, solveMinScore });
    if (!sv.ok) {
      console.error(`\n${sv.message}`);
      db.finishRun(runId, "failed");
      releaseWorkLease();
      db.close();
      process.exitCode = 1;
    }
    return sv.ok;
  }
  // The eval-cache fingerprints this process will evaluate under (suite name -> evaluationFingerprint),
  // recorded on the run row BEFORE any eval opens. The dashboard filters its display lookups by these,
  // so a leftover evaluation the loop's cache would NOT reuse (older contract, since-edited suite) shows
  // as pending remeasure instead of prefilled values that are about to be recalculated. Refreshed on
  // every start/resume — the map mirrors what THIS process requests, matching completeEvaluation exactly.
  const suiteFingerprints = {};
  if (suiteName) suiteFingerprints[suiteName] = fingerprintFor(suite);
  if (valName) suiteFingerprints[valName] = fingerprintFor(val);
  if (!attempts.length) {
    db.startRun({ id: runId, suite: suiteName, val: valName, holdout: holdoutName, model: headlineModel, models, mutatorModel, replicates, weights, seedHash, status: "running", launchJson, suiteFingerprints, strategy: strategy.id, strategyOpts, formula });
    db.bumpRoundsTarget(runId, rounds); // seed the round CAP from --rounds (the loop re-reads it each round)
    if (!(await runSolvePhase())) return;
    // Open the round-0 (seed) node NOW — before the eval — so the dashboard shows a live card whose
    // build/grade bars fill as the seed's cells complete, like rounds 1+ (which record the attempt before
    // scoring). Scores/verdict settle below via setAttemptOutcome. Without this the seed card only appears
    // once the entire seed eval is done, i.e. it shows up already finished (no bars filling live).
    db.recordAttempt({ runId, round: 0, candidateHash: seedHash, parentHash: null, summary: "seed", reasoning: null, accepted: true });
    // Measure each model's raw seed cost/steps (ref omitted → raw) → per-model reference. With --floor on
    // this same seed-on-train eval also runs the control cells (seedConditions), measured once for the run.
    const seedRaw = await scoreAcrossModels(seedHash, suite, null, seedConditions(suite)).catch(bailOnPartial);
    for (const m of models) refByModel[m] = { cost: seedRaw.byModel[m]?.cost ?? 1, steps: seedRaw.byModel[m]?.steps ?? 1 };
    const seed = await scoreAcrossModels(seedHash, suite, refByModel, seedConditions(suite)).catch(bailOnPartial);
    db.setAttemptOutcome(runId, 0, { scores: seed.avg, accepted: true });
    logRound(0, `seed ${seedHash.slice(0, 12)}`, seed, null);
    if (floor) floorReport(seed.byModel);
    attempts = db.attemptsFor(runId);
  } else {
    // Re-open the run as running for the dashboard: it was finished 'complete', but we're resuming (e.g.
    // "Add rounds") and about to run more rounds, so the live launch stream + banner must read as active
    // again. finishRun settles it back to 'complete' at the end. (Symmetric with startRun on the fresh path.)
    db.markRunRunning(runId);
    db.setRunSuiteFingerprints(runId, suiteFingerprints); // refresh: display filtering must track THIS process's contract
    db.bumpRoundsTarget(runId, rounds); // honor the (resumed) --rounds as a cap floor; MAX keeps any higher one
    // Solve on resume: a no-op once complete; tops up when --solve is newly enabled over this run.
    if (!(await runSolvePhase())) return;
    // Rebuild per-model refs from the cached seed evals (round 0 is complete → cache hits, no spend) —
    // the refs are always derived at runtime, never read from the run row. With --floor newly turned on
    // over an existing run, seedConditions tops up the seed's control cells here (design v3 §4.2).
    const seedRaw = await scoreAcrossModels(seedHash, suite, null, seedConditions(suite)).catch(bailOnPartial);
    for (const m of models) refByModel[m] = { cost: seedRaw.byModel[m]?.cost ?? 1, steps: seedRaw.byModel[m]?.steps ?? 1 };
    // A crash between opening the seed card and settling its score leaves round 0 unsettled; settle it now
    // from the (cached / resumed) seed eval so the incumbent has real scores — resume relies on round 0
    // being a settled, accepted incumbent.
    const seed0 = attempts.find((a) => a.round === 0);
    if (seed0 && seed0.composite == null) {
      const seed = await scoreAcrossModels(seedHash, suite, refByModel, seedConditions(suite)).catch(bailOnPartial);
      db.setAttemptOutcome(runId, 0, { scores: seed.avg, accepted: true });
      attempts = db.attemptsFor(runId);
    }
    if (floor) floorReport(seedRaw.byModel);
    console.log(`\nresuming — ${new Set(attempts.map((a) => a.round)).size} prior round(s) in run ${runId}`);
  }

  // Validation refs (design: validation is the gate). Symmetric with the train refByModel above — each
  // model's OWN seed cost/steps on the VALIDATION suite, measured once at the seed (fresh) and re-derived
  // from the cache on resume (no spend). This is the seed's first VALIDATION eval (a real spend at
  // round 0), so a candidate's gate delta is normalized to the same seed footing as the train curve.
  const valRefByModel = {};
  {
    const valSeedRaw = await scoreAcrossModels(seedHash, val, null).catch(bailOnPartial);
    for (const m of models) valRefByModel[m] = { cost: valSeedRaw.byModel[m]?.cost ?? 1, steps: valSeedRaw.byModel[m]?.steps ?? 1 };
  }

  const incumbentFrom = (rows) => {
    const e = championAttempt(rows);
    return e ? { round: e.round, candidateHash: e.candidate_hash, scores: { eval: e.eval, cost: e.cost, steps: e.steps, composite: e.composite } } : null;
  };
  const settledAttempts = generationRecovery
    ? attempts.filter((a) => a.round < generationRecovery.round)
    : attempts;
  let incumbent = incumbentFrom(settledAttempts);
  // Per-model breakdown of the incumbent for the agent briefing (cache hits → no spend).
  let incumbentByModel = incumbent ? (await scoreAcrossModels(incumbent.candidateHash, suite, refByModel).catch(bailOnPartial)).byModel : {};
  // The incumbent's VALIDATION scores — the baseline the gate pairs each candidate against. Re-derived
  // from the cached val eval on start/resume (no spend), like incumbentByModel.
  let incumbentVal = incumbent ? await scoreAcrossModels(incumbent.candidateHash, val, valRefByModel).catch(bailOnPartial) : null;
  let incumbentValByModel = incumbentVal?.byModel ?? {};
  let incumbentValScores = incumbentVal?.avg ?? null;
  let startRound = generationRecovery?.round ?? (attempts[attempts.length - 1].round + 1);
  if (generationRecovery) console.log(`resuming incomplete ${strategy.id} generation ${generationRecovery.round} (${generationRecovery.rows.length} persisted sibling row(s))`);

  // Paired per-task composite deltas, candidate vs a baseline on ONE suite (pipeline §2): same task
  // under the same model → one pair, so task difficulty cancels and the spread of the deltas measures
  // the replicate noise the gate must clear. Pairs pool across models (each model contributes its own
  // task pairs — equal weight, like the gate's average). Reads only the DB (no extra eval spend).
  // Returns { mean, n, ds } or null when there is nothing to pair (e.g. round 0 has no incumbent eval).
  // Called on the VALIDATION suite (candByModel=candidate's val, baselineByModel=incumbent's val,
  // refs=valRefByModel); the gate statistic's SE/df are then derived by pooledPaired (noise.js) from
  // these raw deltas plus the run's prior-round residual pool (valNoisePool below).
  function pairedDeltas(candByModel, baselineByModel, refs) {
    const ds = [];
    for (const m of models) {
      const a = candByModel?.[m]?.evalId;
      const b = baselineByModel?.[m]?.evalId;
      if (!a || !b || a === b) continue;
      const ref = refs?.[m] ?? { cost: 1, steps: 1 };
      const cand = new Map(perTaskScores(db, cfg, a, ref, formula).map((t) => [t.task, t.composite]));
      for (const t of perTaskScores(db, cfg, b, ref, formula)) {
        const c = cand.get(t.task);
        if (c != null && t.composite != null) ds.push(c - t.composite);
      }
    }
    const n = ds.length;
    if (!n) return null;
    const mean = ds.reduce((x, y) => x + y, 0) / n;
    return { mean, n, ds };
  }

  // The run's prior-round residual pool — the noise scale the gate's SE is estimated from (noise.js,
  // pooled July 2026). Every earlier candidate holding COMPLETE val evals under THIS process's cache
  // fingerprint is paired against the incumbent it faced (championAttempt replayed over the round
  // prefix — the same reconstruction resume itself uses), its deltas centered on their own mean so
  // the candidate's genuine effect drops out and only replicate spread pools; df += n−1 per
  // candidate. Pure DB reads (evaluationFor — can never trigger an eval), recomputed each round:
  // no incremental state, so a live run and a resume build the identical pool.
  function valNoisePool(uptoRound) {
    const rows = db.attemptsFor(runId);
    const valFp = suiteFingerprints[valName];
    const residuals = [];
    const seen = new Set(); // a re-submitted identical genome reuses the same cached evals — the
    let df = 0;             // identical comparison carries no new noise information, pool it once
    for (const a of rows) {
      if (!a.candidate_hash || !(a.round > 0 && a.round < uptoRound)) continue;
      const base = incumbentFrom(rows.filter((p) => p.round < a.round));
      if (!base?.candidateHash || base.candidateHash === a.candidate_hash) continue;
      const key = `${a.candidate_hash}::${base.candidateHash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const candByModel = {};
      const baseByModel = {};
      for (const m of models) {
        const ce = db.evaluationFor({ genomeHash: a.candidate_hash, model: m, replicates, suiteId: val.suiteId, split: val.split, evalFingerprint: valFp });
        const be = db.evaluationFor({ genomeHash: base.candidateHash, model: m, replicates, suiteId: val.suiteId, split: val.split, evalFingerprint: valFp });
        if (ce?.status !== "complete" || be?.status !== "complete" || ce.id === be.id) continue;
        candByModel[m] = { evalId: ce.id };
        baseByModel[m] = { evalId: be.id };
      }
      const pd = pairedDeltas(candByModel, baseByModel, valRefByModel);
      if (!pd || pd.n < 2) continue; // a single pair centers to 0 — no spread information
      for (const d of pd.ds) residuals.push(d - pd.mean);
      df += pd.n - 1;
    }
    return { residuals, df };
  }

  // v4: per-strategy scratch state carried across rounds. `population` uses it for the pool; others
  // leave it {}. Rehydrated from the DB on resume so a crashed run's next generation picks up right.
  const ctxState = {};
  const lastPoolSnapshot = [...settledAttempts].reverse().find((a) => a.pool_snapshot);
  if (lastPoolSnapshot && strategy.id === "population") {
    try { ctxState.pool = JSON.parse(lastPoolSnapshot.pool_snapshot); } catch {}
  }

  // How many times a broken-reference candidate is handed BACK to the mutator to fix in-context before the
  // round is abandoned as an error. Each retry re-invokes it on its OWN previous (broken) output with the
  // critic's complaint — so a structural slip becomes feedback it corrects, not a thrown-away round.
  // Build ONE candidate (mutate → critic-retry → check). Extracted so strategies with multiple
  // candidates per round (branching, population) can invoke it per candidate. Returns { m, refs,
  // candidateDir } where m carries the {ok, summary, reasoning, reason} contract of mutate.js.
  // Evidence basis for a candidate: the TRAIN scores + per-model breakdown of the genome it actually
  // mutates. Greedy/branching candidates root at the incumbent (loop-scope state, no lookup);
  // population children root at a rank-picked pool parent — the child must diagnose ITS parent's
  // failures, not the leader's. Every pool member was train-evaluated when it entered the run, so
  // scoreAcrossModels here is a content-addressed cache hit — no spend.
  async function evidenceBasis(cand) {
    if (!incumbent || !cand.parentHash || cand.parentHash === incumbent.candidateHash) {
      return { subject: incumbent, byModel: incumbentByModel, subjectIsParent: false };
    }
    const cs = await scoreAcrossModels(cand.parentHash, suite, refByModel);
    const rec = birthAttempt(db.attemptsFor(runId), cand.parentHash);
    return {
      subject: { round: rec?.round ?? incumbent.round, candidateHash: cand.parentHash, scores: cs.avg },
      byModel: cs.byModel,
      subjectIsParent: true,
    };
  }

  async function buildOne(cand, outDirBase, briefingHint) {
    // Re-render the briefing FOR THIS CANDIDATE: per-candidate strategyHint, evidence keyed to the
    // genome THIS candidate mutates (its parent), and — for crossover children — each merge parent's
    // own evaluation table so the mutator knows what each parent is good/bad at.
    const basis = await evidenceBasis(cand);
    const refEvidence = [];
    for (const h of cand.refHashes ?? []) {
      const cs = await scoreAcrossModels(h, suite, refByModel); // cache hit — pool members are already evaluated
      refEvidence.push({ hash: h, scores: cs.avg, failures: failureEvidence(cs.byModel) });
    }
    const solveRows = solveEnabled ? db.bestSolutions(runId) : null;
    // Author-from-scratch frame: the genome this candidate mutates has an EMPTY SKILL.md body (the
    // --scratch stub, or a re-mutate of it after rejected rounds). Detected from the parent itself —
    // not the scratch flag — so the briefing flips back to "improve" the moment a body exists.
    let authorFromScratch = false;
    try { authorFromScratch = skillBody(genomeDir(cand.parentHash)) === ""; } catch { /* pruned/odd genome — default to the improve frame */ }
    fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), basis.subject, basis.byModel, models, {
      failures: failureEvidence(basis.byModel), formula, strategyHint: briefingHint,
      meta: db.runById(runId)?.meta_md ?? null, gatedOnValidation: true,
      solve: solveRows, mutatorModel, goal, description: skillDesc,
      subjectIsParent: basis.subjectIsParent, refEvidence: refEvidence.length ? refEvidence : null,
      authorFromScratch,
    }));
    // Each mutate invocation gets a fresh CONTAINER (mutate.js stages skill/ + read-only refs/solve/
    // briefing copies into it — the agent's whole visible world). The critic and the commit read the
    // skill subdir (m.dir); a retry re-stages a sibling container rooted at the previous attempt's
    // skill dir, so the agent continues from its own broken output.
    let containerDir = outDirBase;
    let base = genomeDir(cand.parentHash);
    const refDirs = (cand.refHashes ?? []).map((h) => genomeDir(h));
    // Ambient evidence/history/tasks material (the briefing's "On demand" paths). Assembled once and
    // re-staged into each retry's fresh sibling container. Best-effort: a failure here degrades to
    // staging less, never to failing the round.
    let staged = [];
    try { staged = assembleStagedFiles({ db, suite, runId, basis, models, replicates, formula, evalFingerprint: suiteFingerprints[suiteName] }); } catch { staged = []; }
    let feedback = null;
    let m, refs;
    for (let attempt = 0; ; attempt++) {
      m = await mutate(base, containerDir, { historyFile: BRIEFING_FILE, model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs, feedback, refs: refDirs, solveTranscripts: solveRows ?? [], staged });
      if (!m.ok) break;
      refs = checkReferences(m.dir);
      if (refs.ok || attempt >= criticRetries) break;
      // Kind-aware complaints: an orphan or reserved name needs different surgery than a dangling
      // pointer, and the fix-retry only works if the agent is told WHICH surgery.
      const describe = (b) =>
        b.kind === "orphan"
          ? `orphan → "${b.file}" is not reachable from SKILL.md by any chain of references — add a \`./skill/${b.file}\` mention or a markdown link from SKILL.md (or another reachable file), or delete the file`
          : b.kind === "reserved-name"
            ? `reserved-name → "${b.ref}" is a RESERVED name that is silently stripped from the committed skill — rename it (e.g. references/, guides/) and update every pointer`
            : b.kind === "symlink"
              ? `symlink → "${b.file}" is a symbolic link/junction, which is dropped from the committed skill — replace it with a real file (copy the content in) or delete it`
              : `${b.kind} → ${b.ref} (in ${b.file})`;
      const why = refs.broken.map(describe).join("; ");
      console.log(`  structural check failed — asking the mutator to fix in-context (try ${attempt + 1}/${criticRetries}): ${why}`);
      feedback =
        `Your previous edit left ${refs.broken.length} structural problem(s): ${why}. The files in your working ` +
        `directory ARE that previous attempt — fix EVERY problem (repair or remove broken pointers, wire orphaned ` +
        `files into SKILL.md's reference chain, rename reserved names) while keeping your intended improvement. ` +
        `Never leave a pointer to a file that does not exist.`;
      base = m.dir;
      containerDir = `${outDirBase}.fix${attempt + 1}`;
    }
    return { m, refs, candidateDir: m.dir };
  }

  // Meta-skill update (pipeline §3): hand the FULL attempt log to an agent (same mutator model —
  // it's optimizer-side work) and store the lessons on the run row, where every subsequent
  // briefing — including all of a branching/population round's siblings — inherits them.
  // Best-effort by design: a failed update logs and moves on; the previous lessons stay in force.
  async function refreshMetaSkill(round) {
    try {
      fs.mkdirSync(WORK_DIR, { recursive: true });
      const historyFile = path.join(WORK_DIR, `meta-r${round}.history.md`);
      const outFile = path.join(WORK_DIR, `meta-r${round}.lessons.md`);
      fs.writeFileSync(historyFile, renderHistoryForMeta(db.attemptsFor(runId), formula));
      const res = await updateMetaSkill(historyFile, outFile, { model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs });
      if (res.ok) {
        db.setRunMeta(runId, res.text, round);
        console.log(`  meta skill updated at round ${round} (${res.text.length} chars) — future briefings carry it`);
      } else {
        console.log(`  meta-skill update skipped: ${res.reason}`);
      }
    } catch (e) {
      console.log(`  meta-skill update skipped: ${e.message}`);
    }
  }

  // The cap is DYNAMIC: the loop condition re-reads rounds_target every iteration, so "Add rounds" (which
  // raises the cap server-side) extends a RUNNING loop with no new process. Falls back to the --rounds arg
  // for legacy/CLI runs with no stored cap.
  for (let r = startRound; r <= (db.roundsTarget(runId) ?? rounds); r++) {
    // The gate's pooled noise scale for this round: prior rounds' centered residuals (valNoisePool),
    // shared by every candidate this round — siblings don't feed each other's band, so the statistic
    // is order-independent within a generation.
    const noisePool = gateZ > 0 ? valNoisePool(r) : null;
    // Strategy decides what to mutate this round (greedy: 1 candidate; branching: K; population: M
    // rank-picked from pool with per-child crossover). All strategies see the same ctx shape.
    const ctx = {
      round: r, incumbent, incumbentByModel, refByModel, formula, models, minImprovement, gateZ,
      // The incumbent's VALIDATION scores — the scale strategies rank on (results[].scored is
      // validation). incumbent.scores stays TRAIN (display/briefing); population seeds its pool
      // from this so the seed entry is comparable to children inserted with validation composites.
      incumbentGateScores: incumbentValScores,
      attempts: db.attemptsFor(runId), strategyOpts, state: ctxState, db,
    };
    const plan = strategy.planRound(ctx);
    const resumeRows = generationRecovery?.round === r ? generationRecovery.rows : [];
    const priorBySequence = new Map(resumeRows.map((a) => [a.sequence ?? 0, a]));
    for (const row of resumeRows) {
      const i = row.sequence ?? 0;
      let refHashes = [];
      try { refHashes = JSON.parse(row.ref_hashes ?? "[]"); } catch {}
      const generated = plan.candidates[i] ?? {};
      plan.candidates[i] = {
        ...generated,
        parentHash: row.parent_hash ?? generated.parentHash,
        refHashes,
        siblingGroup: row.sibling_group ?? generated.siblingGroup,
        role: row.strategy_role ?? generated.role,
      };
    }
    const isMulti = plan.candidates.length > 1;
    const results = [];
    const rSummaries = [];  // running list for branching-style diversity

    for (let i = 0; i < plan.candidates.length; i++) {
      const cand = plan.candidates[i];
      const outDir = path.join(WORK_DIR, isMulti ? `round-${r}.c${i}` : `round-${r}`);
      // Splice prior sibling summaries into this candidate's hint. The strategy may own the framing
      // (branching: the first successful attempt's summary is the ROUND OBJECTIVE all later attempts
      // re-implement); the default framing is divergent — see what was tried, produce something
      // different ("diversity without temperature": even a temperature-locked mutator diversifies
      // when it can SEE what it just tried).
      let hint = cand.briefingHint;
      if (isMulti && i > 0 && rSummaries.length) {
        hint = (hint ?? "") + (typeof strategy.siblingContext === "function"
          ? strategy.siblingContext(rSummaries)
          : "\n\nSiblings this round so far:\n" + rSummaries.map((s, j) => `  ${j + 1}. ${s}`).join("\n"));
      }
      const label = isMulti ? `round ${r}.c${i}` : `round ${r}`;
      const prior = priorBySequence.get(i);
      const terminalPrior = prior && (
        !prior.candidate_hash
        || prior.note === "no change"
        || String(prior.note ?? "").startsWith("mutate failed:")
        || String(prior.note ?? "").startsWith("structural check failed")
        || String(prior.note ?? "").startsWith("eval incomplete")
      );
      let m;
      let committed;
      let resumedCandidate = false;
      if (prior && prior.note !== "mutating") {
        if (terminalPrior) {
          console.log(`\n${label}: already settled before crash — reusing its rejection`);
          results.push({ ok: false });
          continue;
        }
        resumedCandidate = true;
        committed = { hash: prior.candidate_hash };
        m = { ok: true, summary: prior.summary, reasoning: prior.reasoning };
        console.log(`\n${label}: reusing committed candidate ${committed.hash.slice(0, 12)} from interrupted generation`);
      } else {
      // Row-first for the MUTATE phase too: open this candidate's card as 'mutating' the moment the
      // agent starts, so the dashboard always shows work in progress (previously the card only
      // appeared at mutate-end, leaving minutes of invisible activity). Every downstream path —
      // success, mutate failure, critic failure, no-op — REPLACEs this row via recordAttempt's
      // INSERT OR REPLACE; a crash leaves it for clearStaleMutating at the next loop start. The
      // briefing renderers filter it out, so the agent never sees its own placeholder.
      db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, accepted: null, note: "mutating", siblingGroup: cand.siblingGroup, strategyRole: cand.role });
      const built = await buildOne(cand, outDir, hint);
      m = built.m;

      if (!m.ok) {
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `mutate failed: ${m.reason}`, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: ERROR — mutate failed (${m.reason})`);
        results.push({ ok: false });
        continue;
      }
      if (!built.refs.ok) {
        const why = built.refs.broken.map((b) => `${b.kind}:${b.ref}`).join("; ");
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `structural check failed (unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"}): ${why}`, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: ERROR — structural check failed, unfixed after ${criticRetries} fix attempt${criticRetries === 1 ? "" : "s"} (${why})`);
        results.push({ ok: false });
        continue;
      }
      committed = commitGenome(built.candidateDir);
      if (committed.hash === cand.parentHash) {
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, scores: incumbent.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change", siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: REJECTED — change was a no-op`);
        results.push({ ok: false });
        continue;
      }
      }
      if (!resumedCandidate) {
        db.insertGenome(committed.hash, cand.parentHash);
        // Row-first liveness: record before eval so the dashboard animates.
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
      }
      if (m.summary) rSummaries.push(m.summary);

      // VALIDATION runs first and is the only input to ranking + KEEP/REJECT. Training is deferred
      // until after strategy integration, so rejected candidates do not consume train cells.
      // Validation is normalized to the seed's val refs and paired against the incumbent's val eval.
      // A candidate whose eval settles below minEvalCompleteness (even after the evaluator's orphan
      // sweep + retry) is not scoreable: reject the ROUND — unlike a seed/baseline eval this must not
      // abort the run; the incumbent stands and the partial eval resumes if that genome is requested again.
      let vcs;
      try {
        vcs = await scoreAcrossModels(committed.hash, val, valRefByModel);
      } catch (err) {
        if (!(err instanceof EvalIncompleteError)) throw err;
        db.setAttemptOutcome(runId, r, i, { accepted: false, note: `eval incomplete (${err.info?.complete ?? "?"}/${err.info?.total ?? "?"} cells complete) — candidate not scoreable this round` });
        console.log(`\n${label}: ERROR — ${err.message}`);
        results.push({ ok: false });
        continue;
      }
      const valDeltas = scoreDeltas(vcs.avg, incumbentValScores);
      // Strategy-facing fields carry VALIDATION. Train/display fields are attached only if the
      // strategy selects this candidate below.
      // Paired per-task gate statistic (pipeline §2) — gateDecision reads .paired.se/.paired.df for
      // the noise threshold; the mean equals valDeltas.composite up to cell imbalance. SE/df pool
      // the candidate's own deltas with the run's prior-round residuals (noise.js).
      const paired = pooledPaired(pairedDeltas(vcs.byModel, incumbentValByModel, valRefByModel), noisePool);
      console.log(`\n${label} (${committed.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
      console.log(`    validation composite ${f4(vcs.avg.composite)} (${sd(valDeltas.composite)}) ← ranking + KEEP/REJECT gate`);
      if (paired?.se != null && gateZ > 0) {
        const mult = tMultiplier(gateZ, paired.df);
        console.log(`    paired Δcomposite (validation) over ${paired.n} task pair(s): mean ${sd(paired.mean)}  pooled robust SE ${f4(paired.se)} (${paired.df} df)  → gate threshold ${f4(minImprovement - mult * paired.se)} (t = ${mult.toFixed(2)} for z=${gateZ})`);
      }
      results.push({
        ok: true,
        cand: committed,
        scored: vcs,
        deltas: valDeltas,
        paired,
        valScored: vcs,
        m,
        label,
        trainingLabel: isMulti ? `c${i} training` : "training",
      });
    }

    // Strategy decides KEEP/REJECT + which candidates merit the training evidence spend.
    const strategyCtx = { ...ctx, attempts: db.attemptsFor(runId) };
    let strategyResults = results;
    let outcome;
    while (true) {
      // Validation is the only strategy input. Training follows selection and supplies evidence only.
      outcome = strategy.integrateRound(strategyCtx, strategyResults);
      const selected = trainingSelections(outcome, results);
      if (!selected.length) break;

      let retrySelection = false;
      for (const { kept, result: res } of selected) {
        try {
          console.log(`    ${res.label}: ${kept ? "selected by validation; running training evidence" : "rejected; running training evidence for the change history"}`);
          const cs = await scoreAcrossModels(res.cand.hash, suite, refByModel);
          const s = cs.avg;
          res.displayScored = cs;
          res.displayDeltas = scoreDeltas(s, incumbent.scores);
          logRound(r, res.trainingLabel, cs, res.displayDeltas);
        } catch (err) {
          if (!(err instanceof EvalIncompleteError)) throw err;
          res.trainingError = err;
          // A kept candidate NEEDS train scores (it becomes the incumbent) — re-integrate without it.
          // A rejected candidate's train eval is evidence only — just proceed without the evidence.
          if (kept) retrySelection = true;
          console.log(`    ${res.label}: training evidence incomplete${kept ? "; excluding candidate from selection" : "; continuing without it"} (${err.info?.complete ?? "?"}/${err.info?.total ?? "?"} cells complete)`);
        }
      }
      if (!retrySelection) break;
      strategyResults = results.map((res) => res?.trainingError ? { ok: false } : res);
    }

    // Population integration is side-effect-free. Commit its final pool only after every survivor has
    // a usable train evaluation.
    if (strategy.id === "population" && outcome.poolSnapshot) {
      ctxState.pool = outcome.poolSnapshot.map((e) => ({ ...e }));
    }
    // Apply the strategy's keeps and (population) pool snapshot. Rejected candidates carry train
    // scores/deltas only when their strategy bought them (greedy's train: true); otherwise NULL.
    const snapshotCarrier = [...outcome.keeps].reverse().find((k) => results[k.index]?.ok)?.index ?? null;
    for (const k of outcome.keeps) {
      const res = results[k.index];
      if (!res || !res.ok) continue;
      const snap = k.index === snapshotCarrier ? outcome.poolSnapshot : null; // one row per generation
      // Persist the TRAIN scores/deltas (the dashboard headline + the mutator's change history). The gate
      // ran on VALIDATION, so lead the note with the validation deltas — decomposed per formula metric
      // (activeMetrics) so a rejection reads as WHAT moved, never WHERE (no per-task validation
      // data) — then the gate's own teaching note (e.g. "kept as a statistical tie").
      const noteMetrics = activeMetrics(formula);
      const detail = ["eval", "cost", "steps"]
        .filter((x) => noteMetrics.has(x) && res.deltas[x] != null)
        .map((x) => `Δ${x} ${sd(res.deltas[x])}`)
        .join(", ");
      const note = `validation Δcomposite ${sd(res.deltas.composite)}${detail ? ` (${detail})` : ""}${k.note ? ` — ${k.note}` : ""}`;
      const outcomeNote = res.trainingError
        ? `${note}; ${k.kept ? "selected by validation, but training evidence was incomplete, so the candidate was excluded" : "training evidence incomplete"}`
        : note;
      db.setAttemptOutcome(runId, r, k.index, { scores: res.displayScored?.avg, deltas: res.displayDeltas, accepted: k.kept, note: outcomeNote, poolSnapshot: snap });
    }
    // Update the incumbent from the strategy's chosen winner. For population the winner might be a
    // pool member from a prior generation — resolve its scores via attemptsFor lookup in that case.
    if (outcome.incumbentHash && outcome.incumbentHash !== incumbent.candidateHash) {
      // Only a result that actually holds train scores can become the incumbent: a same-hash sibling
      // excluded for a training failure (trainingError, no displayScored) must not shadow the one
      // that was re-selected and trained.
      const winnerRes = results.find((r) => r.ok && !r.trainingError && r.displayScored && r.cand?.hash === outcome.incumbentHash);
      if (winnerRes) {
        // Display/briefing scores = TRAIN; the next round's gate baseline = VALIDATION.
        incumbent = { round: r, candidateHash: winnerRes.cand.hash, scores: winnerRes.displayScored.avg };
        incumbentByModel = winnerRes.displayScored.byModel;
        incumbentValByModel = winnerRes.valScored.byModel;
        incumbentValScores = winnerRes.valScored.avg;
      } else {
        // Population fell back to an older pool member — re-derive its scores from the DB, and the
        // gate baseline from the cached val eval (no spend) so the next round pairs against the
        // right validation eval.
        const rec = birthAttempt(db.attemptsFor(runId), outcome.incumbentHash);
        if (rec) {
          incumbent = { round: rec.round, candidateHash: rec.candidate_hash, scores: { eval: rec.eval, cost: rec.cost, steps: rec.steps, composite: rec.composite } };
          const it = await scoreAcrossModels(rec.candidate_hash, suite, refByModel).catch(bailOnPartial);
          incumbentByModel = it.byModel;
          const iv = await scoreAcrossModels(rec.candidate_hash, val, valRefByModel).catch(bailOnPartial);
          incumbentValByModel = iv.byModel;
          incumbentValScores = iv.avg;
        }
      }
      console.log(`  KEEP — ${models.length > 1 ? "average " : ""}composite improved${outcome.note ? ` (${outcome.note})` : ""}`);
    } else if (results.some((r) => r.ok)) {
      console.log(`  REJECT — ${models.length > 1 ? "average " : ""}composite did not improve${outcome.note ? ` (${outcome.note})` : ""}`);
    }

    // Periodic meta-skill update (pipeline §3) — after the round settles, so the freshest
    // verdict is part of the log the lessons are re-derived from.
    if (metaSkillEvery > 0 && r % metaSkillEvery === 0) await refreshMetaSkill(r);
  }

  // Champion. The test suite is NEVER evaluated by the loop — testing is on-demand (the dashboard's
  // "Run test" button / `run.mjs --test-run`), so the mutation spend and the test spend stay separate
  // and a test measurement only happens when you ask for one.
  const champ = incumbent;
  console.log(`\nchampion: round ${champ.round} ${champ.candidateHash.slice(0, 12)}  composite ${f4(champ.scores.composite)} (eval ${f4(champ.scores.eval)}, cost ${f4(champ.scores.cost)}, steps ${f4(champ.scores.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidateHash)}`);
  console.log(`validation suite ${valName} (gate): champion validation composite ${f4(incumbentValScores?.composite)} (eval ${f4(incumbentValScores?.eval)}, cost ${f4(incumbentValScores?.cost)}, steps ${f4(incumbentValScores?.steps)})`);
  if (holdout) console.log(`test suite ${holdoutName}: not evaluated — use the dashboard's "Run test" (or run.mjs --test-run ${runId} --suite ${holdoutArg}) to measure the champion lineage (seed → current champion) on it.`);

  db.finishRun(runId, "complete");
  releaseWorkLease();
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
