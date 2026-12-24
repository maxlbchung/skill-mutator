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
//             wSteps·steps_m/seedSteps_m, normalized per model). The gate (strategies/gate.js) reads the
//             PAIRED per-task composite deltas on VALIDATION as WIN / TIE / LOSS against a noise band of
//             t(df)·SE: wins and statistical ties become the new incumbent, a decisive loss — against
//             the incumbent, or against the best skill kept so far — is REJECTED, logged and discarded.
//             The next round mutates the LAST KEPT incumbent; the run's CHAMPION is the kept skill with
//             the best validation composite (champion.js). Test is never auto-run — it's measured on demand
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
import { averageScores, makeEvaluator, EvalIncompleteError } from "./evaluator.js";
import { reapOrphans, startReapWatchdog } from "./reap.js";
import { jobGuardExe } from "./sandbox/jobguard.js";
import { commitGenome, commitScratchSeed, genomeDir, restoreFrontmatter, SCRATCH_DESCRIPTION } from "./genome.js";
import { diffGenomes } from "./diff.js";
import { skillBody, skillDescription } from "./eval/prompts.js";
import { mutate, solveStageName } from "./mutate.js";
import { updateMetaSkill } from "./meta-skill.js";
import { ensureSolved } from "./solve.js";
import { checkReferences, describeProblem } from "./critic.js";
import { memoNote, memorisedText, taskTexts } from "./memo-guard.js";
import { composite, controlScores, perTaskScores, scoreEvaluation } from "./score.js";
import { cellCost, cellMeanScore } from "./eval/cost.js";
import { contribution, defaultCompositeFrom, canonicalize, activeMetrics, maximizeSentence, proseFor, METRICS, validate as validateFormula } from "./formulas.js";
import { getStrategy, DEFAULT_STRATEGY, validateStrategyOptions } from "./strategies/index.js";
import { buildAgentFingerprint, mutatorAgentFingerprint, evaluatorProtocolHash, optimizerProtocolHash, suiteContentHash, stableJson, sha256 } from "./identity.js";
import { championAttempt, incumbentAttempt } from "./champion.js";
import { attemptLabel, compareVerdict } from "./strategies/gate.js";
import { nullEffectSE, pairedTaskDeltas, pooledPaired, sampleVariance, tMultiplier } from "./strategies/noise.js";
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

// Per-model cost/steps normalization refs from the seed's scores ({ [model]: { cost, steps } }). A metric
// the formula divides by the seed's value must exist: substituting 1 would silently put raw dollars where
// a ratio belongs, on a scale no other composite of the run shares. Metrics the formula never normalizes
// stay at the neutral 1. Exported for test-run.js, which rebuilds the same refs from the cache.
export function seedRefs(byModel, models, formula, what) {
  const needed = new Set((formula?.terms ?? []).filter((t) => t.normalize === "seed" && Number(t.coefficient) !== 0).map((t) => t.metric));
  const refs = {};
  for (const m of models) {
    refs[m] = {};
    for (const k of ["cost", "steps"]) {
      const v = byModel?.[m]?.[k];
      if (v == null && needed.has(k)) throw new Error(`no seed ${k} for ${m} on ${what} — the composite divides ${k} by it, so nothing can be scored on this run's scale`);
      refs[m][k] = v ?? 1;
    }
  }
  return refs;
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
// Counted in rounds: a branching round of three siblings is one move of the search, not three.
const RECENT_ROUNDS = 5;
const RECENT_MAX_ROWS = 10; // older rounds make way beyond this

// How to read the per-attempt labels (gate.js attemptLabel), shared by the briefing and the full log.
const VERDICT_LEGEND =
  `Attempt labels: WIN = kept, better by more than replicate noise explains; TIE (kept) = kept, but the ` +
  `difference is within noise, so it is no evidence that the edit helped; REJECTED = the attempt's note ` +
  `says why (decisively worse, or outranked by another candidate).`;

// What an attempt's deltas are measured against. Population children are compared with the pool member
// they were mutated from; greedy/branching candidates always mutate the incumbent.
const isPoolChild = (e) => e.strategy_role === "mut-child" || e.strategy_role === "cross-child";
const deltaBase = (e) => (isPoolChild(e) ? "its parent" : "the incumbent it was built on");

// "4" or "4.1": how one attempt is named everywhere the mutator reads — the ledger, history/round-4.1.diff,
// evidence/attempts/round-4.1/. Sequence 0 (greedy's only candidate, a generation's first) has no suffix.
const attemptId = (e) => `${e.round}${e.sequence > 0 ? `.${e.sequence}` : ""}`;

// Attempts that were never scored. gate.js would label them REJECTED, which reads as "this idea was tried and
// lost"; the note says what happened instead.
const NEVER_SCORED = /^(?:no change|duplicate of |mutate failed:|structural check failed|eval incomplete)/;
const historyLabel = (e) =>
  e.round > 0 && e.accepted == null ? "IN PROGRESS (this round, not scored yet)"
  : e.round > 0 && !e.accepted && NEVER_SCORED.test(e.note ?? "") ? "NOT EVALUATED"
  : attemptLabel(e);

// The briefing's copy of a note: the verdict and its SE, without the noise-band arithmetic, which is in the
// ledger. Several rounds of several candidates are shown, and that part is the bulk of each.
const briefNote = (note) => note.replace(/, paired over \d+ tasks?; noise band [^()]*\([^()]*\)/g, "");

// Notes name a round's candidates c0, c1, …; everything the mutator can open names them by attemptId.
const siblingLegend = (rows) =>
  rows.some((e) => e.sequence > 0) ? " Candidates of one round K are numbered K, K.1, K.2 (c0, c1, c2 in the notes)." : "";

// The chain of attempts that produced `hash`, seed first: "0 -> 1 -> 3.1". null when it can't be traced.
function lineageLabel(attempts, hash) {
  const chain = [];
  for (let at = hash; at && chain.length <= attempts.length;) {
    const row = attempts.find((a) => a.candidate_hash === at && !NEVER_SCORED.test(a.note ?? ""));
    if (!row) return null;
    chain.unshift(attemptId(row));
    at = row.round === 0 ? null : row.parent_hash;
  }
  return chain.length ? chain.join(" -> ") : null;
}

const usd = (x) => `$${Number(x).toPrecision(3)}`;
const x2 = (x) => `${Number(x).toFixed(2)}x seed`;
const num = (x) => String(x < 1 && x >= 0.995 ? Math.round(x * 1e4) / 1e4 : Math.round(x * 100) / 100); // 0.997 is not a pass

// "train delta vs …: eval +0.0724, cost -0.07x seed, …" for one attempt. The rows hold raw dollars and tool
// calls; the formula divides them by the seed's, so that is the unit shown when the refs are known (with
// several models, the mean delta over the mean ref).
function deltaLine(e, active, refByModel, suffix = "") {
  const seed = (k) => { const v = Object.values(refByModel ?? {}).map((r) => r[k]).filter((x) => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const rel = (k, d) => { const ref = d == null ? null : seed(k); return ref ? `${k} ${d >= 0 ? "+" : ""}${x2(d / ref)}` : `${k} ${sd(d)}`; };
  const parts = [];
  if (active.has("eval")) parts.push(`eval ${sd(e.d_eval)}`);
  if (active.has("cost")) parts.push(rel("cost", e.d_cost));
  if (active.has("steps")) parts.push(rel("steps", e.d_steps));
  parts.push(`composite ${sd(e.d_composite)}`);
  return `train delta vs ${deltaBase(e)}${suffix}: ${parts.join(", ")}`;
}

// When the validation suite is too blunt to steer a search (reportResolution): fewer tasks than this, or
// a smallest reliably detectable effect above this many composite points. Both only trigger a warning; the
// levels are judgment calls (a tenth of the whole eval range is a lot to ask of one edit), not measurements.
const MIN_VAL_TASKS = 10;
const MAX_DETECTABLE = 0.1;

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

// Branching/population write several sibling rows before integrating the generation. If the process
// dies after one or more candidates were committed, the newest generation contains unsettled rows.
// Resume that same generation; greedy intentionally retains its historical "crash consumes a round"
// policy — except for a round the loop itself stopped because the environment was down (OUTAGE_NOTE): its
// candidate is committed and was never measured, so the relaunch evaluates it instead of discarding it.
// Exported so the recovery boundary is directly testable.
export const OUTAGE_NOTE = "stopped by an outage";
const stoppedByOutage = (a) => a.accepted == null && String(a.note ?? "").startsWith(OUTAGE_NOTE);
export function recoverableGeneration(attempts, strategyId) {
  if (!attempts?.length || (strategyId === "greedy" && !attempts.some(stoppedByOutage))) return null;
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

// Tasks listed in the briefing's per-task section; the rest are in evidence/current/INDEX.md.
const FAILURE_TASKS = 8;

// The mutator agent's briefing — the run-scoped projection of the change history (design §5: the agent
// is handed THIS rendered file, never the DB). Reads db.attemptsFor(runId), so it sees only its own run.
// With multiple eval models the agent gets the AVERAGE (the optimization target) AND a SEPARATE report
// per model for the incumbent, so it can target changes that hold across models. `failures` (per-task
// composite/eval/cost/steps + per-test means of the incumbent's train eval, worst composite first)
// points the agent at where composite is actually lost — failed tests or expensive rollouts alike.
// `refByModel` holds the seed's cost/steps per model, the unit the formula divides by: raw dollars mean
// nothing next to a 0-1 eval. `repair` renders the version a fix-retry gets: same facts, no instruction to
// make a change.
export function renderForAgent(attempts, incumbent, incumbentByModel, models, { failures = null, formula = null, strategyHint = null, meta = null, gatedOnValidation = false, solve = null, mutatorModel = null, subjectIsParent = false, refEvidence = null, goal = null, description = null, authorFromScratch = false, poolSize = null, refByModel = null, repair = false } = {}) {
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
      (poolSize != null
        ? `There is no single incumbent: a new skill is KEPT when its ${multi ? "AVERAGE composite across the models" : "composite"} ` +
          `ranks among the best ${poolSize} skills found so far, which form the pool that parents are drawn from. `
        : multi
        ? `The KEEP/REJECT gate is the AVERAGE composite across the models: a change is kept unless that ` +
          `average is DECISIVELY worse than the incumbent, or than the best skill kept so far. A change that ` +
          `helps one model but clearly hurts another may still be rejected. `
        : `A change is KEPT unless the composite is DECISIVELY worse than the incumbent, or than the best skill kept so far. `) +
      (multi ? `Prefer improvements that hold across ALL models. ` : "") +
      `${VERDICT_LEGEND} Aim for clear improvements.`
  );
  if (gatedOnValidation) {
    const noteDeltas = ["composite", ...METRICS.filter((m) => activeSet.has(m))].map((m) => `Δ${m}`).join(", ");
    L.push("");
    L.push(
      "Everything per-task below is TRAINING evidence, and only attempts that were evaluated on train have " +
        "any; use it to see WHERE points are lost and what to fix. KEEP/REJECT is decided first on a SEPARATE held-out " +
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
  if (strategyHint && !repair) {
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
        `a task you solved, contrast its rollout (in ../evidence/current/) with your demonstration: what must the ` +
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
      : poolSize != null
      ? `# Current skill scores (the pool parent you are mutating — created round ${incumbent.round}; the pool leader)`
      : `# Current skill scores (incumbent — round ${incumbent.round})`);
    if (multi) L.push("AVERAGE (the optimization target):");
    // What each metric costs or earns, in composite points. Averaged over the models, as the score is.
    const perModel = models.filter((m) => refByModel?.[m] && (incumbentByModel?.[m] || !multi)).map((m) => ({ raw: incumbentByModel?.[m] ?? incumbent.scores, ref: refByModel[m] }));
    const over = (fn) => { const v = perModel.map(fn).filter((x) => x != null && Number.isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const explain = (metric) => {
      const ratio = over(({ raw, ref }) => (raw[metric] != null && ref[metric] ? raw[metric] / ref[metric] : null));
      const points = over(({ raw, ref }) => contribution(formula, metric, raw, ref));
      const parts = [ratio != null ? x2(ratio) : null, points != null ? `contributes ${sd(points)}` : null].filter(Boolean);
      return parts.length ? `  (${parts.join(", ")})` : "";
    };
    if (hasEval) L.push(`- eval:      ${f4(incumbent.scores.eval)}`);
    if (hasCost) L.push(`- cost:      ${incumbent.scores.cost == null ? "n/a" : usd(incumbent.scores.cost)} per task${explain("cost")}`);
    if (hasSteps) L.push(`- steps:     ${incumbent.scores.steps == null ? "n/a" : num(incumbent.scores.steps)} per task${explain("steps")}`);
    L.push(`- composite: ${f4(incumbent.scores.composite)}`);
    const lineage = incumbent.candidateHash ? lineageLabel(attempts, incumbent.candidateHash) : null;
    if (lineage && lineage !== "0") L.push(`Lineage of this skill: ${lineage}. It contains the changes of these attempts and no others.`);
    const ms = multi ? models.filter((m) => incumbentByModel?.[m]) : [];
    if (ms.length) {
      L.push("");
      L.push("Per eval model:");
      for (const m of ms) {
        const x = incumbentByModel[m];
        const parts = [];
        if (hasEval) parts.push(`eval ${f4(x.eval)}`);
        const ref = refByModel?.[m];
        if (hasCost) parts.push(`cost ${ref?.cost ? x2(x.cost / ref.cost) : f4(x.cost)}`);
        if (hasSteps) parts.push(`steps ${ref?.steps ? x2(x.steps / ref.steps) : f4(x.steps)}`);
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
    const ownParent = subjectIsParent || poolSize != null; // a pool has no incumbent, only parents
    const who = ownParent ? "the skill you are mutating" : "the incumbent";
    L.push("");
    L.push(`# ${ownParent ? "Failure evidence for the skill you are mutating" : "Incumbent failure evidence"} (training suite, worst composite first)`);
    L.push(
      `${failures.length > FAILURE_TASKS ? `The ${FAILURE_TASKS} worst of ${failures.length} tasks` : "Per-task scores"} for ${who}; [ ] holds the eval of each replicate. ` +
      `A task can lose composite by failing tests or by costing too much even at full marks. Full table: ../evidence/current/INDEX.md`
    );
    for (const t of failures.slice(0, FAILURE_TASKS)) {
      const parts = [];
      if (t.scores?.composite != null) parts.push(`composite ${Number(t.scores.composite).toFixed(3)}`);
      const flat = (t.reps ?? []).flatMap((r) => r.scores);
      const spread = (t.reps ?? []).map((r) => `${multi ? `${r.model} ` : ""}[${r.scores.map(num).join(", ")}]${r.unfinished ? ` + ${r.unfinished} unfinished` : ""}`).join(", ");
      const tag = !flat.length ? "" : flat.every((x) => x >= 0.999) ? "" : flat.every((x) => x < 0.999) ? " LOSES POINTS IN EVERY REPLICATE" : " FLAKY";
      parts.push(`eval ${num(t.scores?.eval ?? t.mean)}${spread ? ` ${spread}${tag}` : ""}`);
      if (hasCost && t.scores?.cost != null) parts.push(`cost ${t.vsSeed?.cost != null ? x2(t.vsSeed.cost) : usd(t.scores.cost)}`);
      if (hasSteps && t.scores?.steps != null) parts.push(`steps ${t.vsSeed?.steps != null ? x2(t.vsSeed.steps) : num(t.scores.steps)}`);
      parts.push(t.failing.length
        ? `failing: ${t.failing.slice(0, 6).map((x) => `${x.name} ${num(x.mean)}`).join(", ")}${t.failing.length > 6 ? `, +${t.failing.length - 6} more` : ""}`
        : "all tests pass");
      L.push(`- task ${t.task}: ${parts.join(" · ")}`);
    }
    if ((failures[0].reps ?? []).length) L.push("One task's difference over a few replicates is often noise: prefer a cause seen in several tasks, or in every replicate of one.");
  }
  // Crossover merge parents (population): each read-only second parent's OWN evaluation — scores and
  // per-task pass/fail tables (no transcripts; its files are in the MERGE directory named in the
  // instructions) — so the mutator decides what to TAKE from each parent instead of merging blind.
  if (refEvidence?.length) {
    refEvidence.forEach((re, i) => {
      const n = i + 2; // the numbering of ../refs/parent-N; the skill being edited is parent 1
      L.push("");
      L.push(`# Merge parent ${n} (read-only, ../refs/parent-${n}/) — its own evaluation`);
      const sparts = [];
      if (hasEval) sparts.push(`eval ${f4(re.scores.eval)}`);
      if (hasCost) sparts.push(`cost ${re.scores.cost == null ? "n/a" : usd(re.scores.cost)}`);
      if (hasSteps) sparts.push(`steps ${re.scores.steps == null ? "n/a" : num(re.scores.steps)}`);
      sparts.push(`composite ${f4(re.scores.composite)}`);
      const born = attempts.find((a) => a.candidate_hash === re.hash);
      L.push(`Scores: ${sparts.join(", ")}.${born ? ` Created in round ${attemptId(born)}; its rollouts are in ../evidence/attempts/round-${attemptId(born)}/.` : ""} What it has that yours lacks, and the reverse: ../history/parent-${n}-vs-parent-1.diff`);
      const mine = new Map((failures ?? []).map((t) => [t.task, t.scores?.eval ?? t.mean]));
      const pairs = (re.failures ?? []).filter((t) => mine.has(t.task)).map((t) => ({ task: t.task, a: mine.get(t.task), b: t.scores?.eval ?? t.mean }));
      const list = (rows) => rows.slice(0, 12).map((x) => `${x.task} (${num(x.a)} vs ${num(x.b)})`).join(", ") + (rows.length > 12 ? `, +${rows.length - 12} more` : "");
      const better = pairs.filter((x) => x.b > x.a + 1e-9);
      const worse = pairs.filter((x) => x.a > x.b + 1e-9);
      const both = pairs.filter((x) => x.a < 0.999 && Math.abs(x.a - x.b) <= 1e-9);
      if (pairs.length) {
        L.push(`Eval per training task, parent 1 vs parent ${n}:`);
        if (!better.length && !worse.length) L.push("- no difference on any task; what separates them is in the scores above");
        else {
          L.push(`- parent ${n} is ahead on: ${better.length ? list(better) : "none"}`);
          L.push(`- parent 1 is ahead on: ${worse.length ? list(worse) : "none"}`);
        }
        if (both.length) L.push(`- both lose the same on: ${list(both)}`);
      }
    });
  }
  // Recent rounds: a short tail of the attempt log so the agent has the last few moves at a glance.
  // Only summary/delta/note — no reasoning, no diffs. The full log and per-round diffs are staged as
  // read-only files (see the "On demand" section) so the briefing stays small.
  // This round's unscored siblings are left out: the "This round" section already lists them.
  const settled = attempts.filter((e) => e.round === 0 || e.accepted != null);
  const allRounds = [...new Set(settled.map((e) => e.round))];
  let shown = allRounds.slice(-RECENT_ROUNDS);
  const rowsOf = (rounds) => settled.filter((e) => rounds.includes(e.round));
  while (shown.length > 1 && rowsOf(shown).length > RECENT_MAX_ROWS) shown = shown.slice(1);
  L.push("");
  L.push(`# Recent rounds (last ${shown.length} of ${allRounds.length} — full log: ../history/ledger.md, per-round diffs: ../history/round-K.diff)`);
  if (!settled.length) L.push("(none yet)");
  if (siblingLegend(rowsOf(shown))) L.push(siblingLegend(rowsOf(shown)).trim());
  for (const e of rowsOf(shown)) {
    L.push("");
    L.push(`## round ${attemptId(e)} — ${historyLabel(e)}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.d_composite != null) L.push(deltaLine(e, activeSet, refByModel, multi ? " (averaged across models)" : ""));
    if (e.note) L.push(`note: ${briefNote(e.note)}`);
  }
  // Pull files: the bulky material lives read-only beside the working directory. The agent reads only
  // what it needs, triggered by what it is about to do.
  L.push("");
  L.push("# On demand (read-only, beside your working directory)");
  L.push(`- ${multi ? "../evidence/current/<model>/<task>-rep<i>.md" : "../evidence/current/<task>-rep<i>.md"} — every rollout of the current skill; INDEX.md there has one row for each.`);
  L.push("- ../evidence/attempts/round-K/ — the rollouts of each trained past attempt.");
  L.push("- ../history/ledger.md — every attempt in full, then train eval per task and attempt.");
  L.push("- ../history/round-K.diff — what round K changed in its own parent. A REJECTED diff is not in your skill.");
  L.push("- ../tasks/<id>.md — the full training task statements.");
  if (repair) return L.join("\n");
  L.push("");
  L.push(
    (authorFromScratch
      ? "Create the initial skill. You have "
      : refEvidence?.length
      ? "Produce ONE merged skill that you expect to beat both parents: start from parent 1 (your working " +
        "directory) and bring in what makes the other parent better where it is ahead. You have "
      : "Make ONE coherent, focused change to the skill that you expect to raise the composite score " +
        "(a new file plus the reference that wires it in counts as one change). You have ") +
      "full file authority in your working directory: EDIT files, ADD new files, DELETE files, and create " +
      "subdirectories — splitting into multiple files is welcome where it helps the eval model. The hard rules " +
      "above are checked deterministically, and breaking one costs you a retry. " +
      (authorFromScratch
        ? "Replace the placeholder `description:` in SKILL.md's frontmatter with one sentence on what the skill does and when to use it. "
        : "Leave SKILL.md's frontmatter alone: `name` and `description` are fixed, and edits to them are undone. ") +
      (goal
        ? "Keep every change true to the objective above — general and portable, never an adapter " +
          "for this eval harness."
        : "Keep the skill GENERAL — a portable method for this kind of task, not an adapter for this eval " +
          "harness: never reference the harness's file names (the statements in ../tasks/ name their input files " +
          "and output paths — those come from the task prompt at eval time, not from the skill), its file " +
          "formats, the benchmark's name, or grading conditions, in any skill file or bundled script.")
  );
  return L.join("\n");
}

// The meta-skill update's input (pipeline §3): the FULL attempt log, compact — summaries/reasonings/
// verdicts/deltas, no diffs. Unlike the briefing (which shows only the recent tail), the update always
// sees every attempt: the lessons are re-derived from scratch each time, so a wrong lesson cannot
// outlive the next update. `table` (taskTable) follows the log; `setup` is prepended for the meta-skill
// update, whose agent, unlike the mutator, has no briefing to say how attempts are scored and selected.
export function renderHistoryForMeta(attempts, formula = null, { setup = null, table = null, refByModel = null } = {}) {
  // Same guard as renderForAgent: in-progress 'mutating' placeholders are not attempts.
  attempts = attempts.filter((e) => e.candidate_hash || e.note !== "mutating");
  // Delta lines name only the metrics the run's formula reads (same rule as every briefing score
  // line); with no formula (legacy callers) all three raw metrics render.
  const active = formula ? activeMetrics(formula) : new Set(METRICS);
  const L = [...(setup ? [setup, ""] : []), "# Full attempt log (every round, oldest first)", VERDICT_LEGEND + siblingLegend(attempts)];
  const idOf = new Map();
  for (const e of attempts) if (e.candidate_hash && !NEVER_SCORED.test(e.note ?? "") && !idOf.has(e.candidate_hash)) idOf.set(e.candidate_hash, attemptId(e));
  for (const e of attempts) {
    L.push("");
    L.push(`## round ${attemptId(e)} — ${historyLabel(e)}${e.strategy_role ? ` (${e.strategy_role})` : ""}`);
    if (e.round > 0) {
      const refs = (() => { try { return JSON.parse(e.ref_hashes ?? "[]"); } catch { return []; } })();
      const parents = [e.parent_hash, ...refs].map((h) => idOf.get(h)).filter((x) => x != null);
      if (parents.length) L.push(`parent: round ${parents.join(" merged with round ")}`);
    }
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null) {
      L.push(deltaLine(e, active, refByModel));
    } else if (e.round > 0 && historyLabel(e) === "REJECTED") {
      L.push("train: not evaluated for this attempt — the validation note below is its only score");
    }
    if (e.note) L.push(`note: ${e.note}`);
  }
  if (table) L.push("", table);
  return L.join("\n");
}

// Train eval per task (rows) and trained attempt (columns), as a markdown table: which tasks moved with
// which change, and which stay lost whatever is tried. Averaged over replicates and models. "" when nothing
// was trained. TRAIN evaluations only — `suite` is the training suite.
const TABLE_ATTEMPTS = 12;
function taskTable({ db, suite, runId, models, replicates }) {
  const columns = [];
  const seen = new Set();
  for (const e of db.attemptsFor(runId)) {
    if (!e.candidate_hash || seen.has(e.candidate_hash)) continue;
    const byTask = new Map();
    for (const m of models) {
      const ev = db.evaluationFor({ genomeHash: e.candidate_hash, model: m, replicates, suiteId: suite.suiteId, split: suite.split });
      for (const c of ev ? db.cellsFor(ev.id) : []) {
        const score = c.condition === "skill" && c.status === "complete" ? cellMeanScore(c) : null;
        if (score != null) (byTask.get(c.task) ?? byTask.set(c.task, []).get(c.task)).push(score);
      }
    }
    if (!byTask.size) continue;
    seen.add(e.candidate_hash);
    columns.push({ id: attemptId(e), label: historyLabel(e), byTask });
  }
  if (!columns.length) return "";
  const shown = columns.length > TABLE_ATTEMPTS ? [columns[0], ...columns.slice(1 - TABLE_ATTEMPTS)] : columns;
  const tasks = [...new Set(shown.flatMap((c) => [...c.byTask.keys()]))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const cell = (c, t) => { const v = c.byTask.get(t); return v ? num(v.reduce((x, y) => x + y, 0) / v.length) : "-"; };
  return [
    `# Train eval per task and attempt (mean of ${replicates} replicate${replicates === 1 ? "" : "s"}${models.length > 1 ? ` x ${models.length} models` : ""}; attempts not evaluated on train are absent${shown.length < columns.length ? `; first and last ${TABLE_ATTEMPTS - 1} of ${columns.length} shown` : ""})`,
    `| task | ${shown.map((c) => `${c.id} ${c.label}`).join(" | ")} |`,
    `|---|${shown.map(() => "---").join("|")}|`,
    ...tasks.map((t) => `| ${t} | ${shown.map((c) => cell(c, t)).join(" | ")} |`),
  ].join("\n");
}

// evidence/current/INDEX.md: one row per rollout of the skill being edited, so the agent can pick what to
// open instead of opening everything. `rows` = [{ model, cell, tests, file }].
function evidenceIndex(rows, multi) {
  const status = (c) => `${c.status === "complete" ? "ok" : c.status}${c.outcome && c.outcome !== "ok" ? ` (${String(c.outcome).replace(/[|\r\n]+/g, " ").slice(0, 80)})` : ""}`;
  return [
    "# Every rollout of the current skill on the training suite",
    `| task |${multi ? " model |" : ""} rep | score | failing tests | steps | output tokens | status | file |`,
    `|---|${multi ? "---|" : ""}---|---|---|---|---|---|---|`,
    ...rows.map(({ model, cell: c, tests, file }) => {
      const failing = tests.filter((t) => t.score < 0.999).map((t) => `${t.name} ${num(t.score)}`);
      const names = failing.slice(0, 5).join(", ").replace(/[|\r\n]+/g, " ") + (failing.length > 5 ? `, +${failing.length - 5} more` : "");
      const score = c.status === "complete" ? cellMeanScore(c) : null;
      return `| ${c.task} |${multi ? ` ${model} |` : ""} ${c.replicate} | ${score == null ? "-" : num(score)} | ${names || "-"} | ${c.steps ?? "-"} | ${c.output_tokens ?? "-"} | ${status(c)} | ${file ?? "(none)"} |`;
    }),
  ].join("\n");
}

// The ambient container material the loop stages beside the writable skill/ (mutate.js writes each
// spec read-only): evidence/ rollouts, the history/ ledger + per-round diffs, and the tasks/
// statements. renderForAgent's "On demand" section points the mutator at exactly these paths; this
// makes them real. Pure over the DB — every read is a content-addressed cache hit, no eval spend —
// and best-effort per slice: a missing genome dir or an untrained attempt drops that evidence, never
// the round. `basis` is buildOne's evidenceBasis; basis.byModel[m].evalId is the TRAIN eval of the
// genome THIS candidate mutates. Exported so the staging rules are testable without a full run.
export function assembleStagedFiles({ db, suite, runId, basis, models, replicates, formula = null, refHashes = [], refByModel = null }) {
  const staged = [];
  const multi = models.length > 1;
  // Evidence filename: the <model>/<task>-rep<i> rule the briefing documents — a model subdir only on
  // multi-model runs, so single-model containers stay flat.
  const evName = (task, replicate, model) => `${multi ? `${model}/` : ""}${task}-rep${replicate}.md`;
  // The ledger's own "round K.S" ids, so an entry maps straight to its diff and evidence dir.
  const label = (e) => `round-${attemptId(e)}`;

  // tasks/<id>.md — the full training task statements (task ids already name on-disk dirs, used as-is).
  try {
    for (const t of suite.tasks ?? []) {
      if (t?.id == null) continue;
      staged.push({ rel: `tasks/${t.id}.md`, content: String(t.prompt ?? "") });
    }
  } catch {}

  // evidence/current/ — every rollout of the genome this candidate mutates, all tasks and replicates,
  // and INDEX.md over them.
  try {
    const rows = [];
    for (const m of models) {
      const evalId = basis?.byModel?.[m]?.evalId;
      if (!evalId) continue;
      const files = new Set();
      for (const row of db.excerptsFor(evalId)) {
        const name = evName(row.task, row.replicate, m);
        files.add(name);
        staged.push({ rel: `evidence/current/${name}`, content: row.excerpt ?? "" });
      }
      for (const cell of db.cellsFor(evalId).filter((c) => c.condition === "skill")) {
        const name = evName(cell.task, cell.replicate, m);
        rows.push({ model: m, cell, tests: db.testsFor(evalId, "skill", cell.task, cell.replicate), file: files.has(name) ? name : null });
      }
    }
    rows.sort((a, b) => a.cell.task.localeCompare(b.cell.task, "en", { numeric: true }) || a.model.localeCompare(b.model) || a.cell.replicate - b.cell.replicate);
    if (rows.length) staged.push({ rel: "evidence/current/INDEX.md", content: evidenceIndex(rows, multi) });
  } catch {}

  // evidence/attempts/round-K/ — the rollouts of each PAST attempt that was train-evaluated. An
  // attempt with no train eval (a branching loser, an old reject) simply has no directory. Skip the
  // in-progress 'mutating' placeholder exactly as renderForAgent does.
  try {
    for (const e of db.attemptsFor(runId).filter((a) => a.candidate_hash || a.note !== "mutating")) {
      if (!e.candidate_hash || NEVER_SCORED.test(e.note ?? "")) continue; // a duplicate's rollouts are its twin's
      for (const m of models) {
        let ev = null;
        try { ev = db.evaluationFor({ genomeHash: e.candidate_hash, model: m, replicates, suiteId: suite.suiteId, split: suite.split }); } catch {}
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
    let table = null;
    try { table = taskTable({ db, suite, runId, models, replicates }); } catch {}
    staged.push({ rel: "history/ledger.md", content: renderHistoryForMeta(db.attemptsFor(runId), formula, { table, refByModel }) });
  } catch {}

  // history/round-K.diff — exactly what each attempt changed. Per-attempt best-effort: a pruned or odd
  // genome dir yields "" (skipped), never a failed round.
  try {
    for (const e of db.attemptsFor(runId)) {
      if (!e.candidate_hash || !e.parent_hash || /^(?:no change|duplicate of )/.test(e.note ?? "")) continue;
      try {
        const d = diffGenomes(genomeDir(e.parent_hash), genomeDir(e.candidate_hash), { maxLines: 400 });
        if (d) staged.push({ rel: `history/${label(e)}.diff`, content: d });
      } catch {}
    }
  } catch {}

  // history/parent-N-vs-parent-1.diff — a crossover's parents against each other ("-" = only in the
  // skill being edited, "+" = only in parent N).
  for (const [i, hash] of refHashes.entries()) {
    try {
      const d = basis?.subject?.candidateHash && diffGenomes(genomeDir(basis.subject.candidateHash), genomeDir(hash), { maxLines: 400 });
      if (d) staged.push({ rel: `history/parent-${i + 2}-vs-parent-1.diff`, content: d });
    } catch {}
  }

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
  // Noise calibration for the lenient KEEP gate (pipeline §2, strategies/gate.js): the band around
  // minImprovement is t(df)·SE of the PAIRED per-task composite deltas; inside it is a tie (kept), below
  // it a decisive loss (rejected). t(df) converges to gateZ as the noise estimate's df accumulate. 0
  // disables the band (raw minImprovement gate).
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
    const repAcc = new Map(); // task -> [{ model, scores: one per finished replicate, unfinished }]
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
        const s = scoreAcc.get(t.task) ?? scoreAcc.set(t.task, { eval: [], cost: [], steps: [], composite: [], costX: [], stepsX: [] }).get(t.task);
        for (const k of ["eval", "cost", "steps", "composite"]) if (t[k] != null) s[k].push(t[k]);
        for (const k of ["cost", "steps"]) if (t[k] != null && refByModel[m]?.[k]) s[`${k}X`].push(t[k] / refByModel[m][k]);
      }
      for (const c of db.cellsFor(evalId).filter((c) => c.condition === "skill").sort((a, b) => a.replicate - b.replicate)) {
        const reps = repAcc.get(c.task) ?? repAcc.set(c.task, []).get(c.task);
        let r = reps.find((x) => x.model === m);
        if (!r) reps.push(r = { model: m, scores: [], unfinished: 0 });
        const score = c.status === "complete" ? cellMeanScore(c) : null;
        if (score == null) r.unfinished++;
        else r.scores.push(score);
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
        vsSeed: s ? { cost: avg(s.costX), steps: avg(s.stepsX) } : null,
        reps: repAcc.get(task) ?? [],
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
  console.log(`strategy=${strategy.id}${Object.keys(strategyOpts).length ? ` ${JSON.stringify(strategyOpts)}` : ""}  formula: ${proseFor(formula)}  minImprovement=${minImprovement}  gateZ=${gateZ}${gateZ > 0 ? " (lenient: ties kept, rejected only when decisively worse — band = t·SE of the paired per-task deltas)" : ""}${metaSkillEvery > 0 ? `  metaSkillEvery=${metaSkillEvery}` : ""}`);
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
  const abortRun = (...lines) => {
    console.error(`\nRUN ABORTED — ${lines.join("\n")}`);
    db.finishRun(runId, "failed");
    releaseWorkLease();
    db.close();
    process.exit(1);
  };
  // The environment is down for every candidate alike (evaluator.js info.outage). Rejecting this one and
  // moving on would burn the remaining rounds on edits nobody measured, so stop with the round open.
  const stopForOutage = (e, round, sequence) => {
    db.setAttemptOutcome(runId, round, sequence, { accepted: null, note: `${OUTAGE_NOTE}: ${e.message.slice(0, 300)}` });
    abortRun(e.message, relaunchAdvice(e, `The environment failed, not the candidate. Relaunching this run continues round ${round} with the same candidate; finished cells are not re-run.`));
  };
  const relaunchAdvice = (e, otherwise) => e.info?.newRun
    ? `Relaunching starts a new run from the seed, measured entirely under the new version. To continue this run instead, restore the old version first.`
    : otherwise;
  const bailOnPartial = (e) => {
    if (!(e instanceof EvalIncompleteError)) throw e;
    abortRun(e.message, relaunchAdvice(e, `Relaunching this run resumes the partial evaluation (only unfinished cells re-run).`));
  };
  // Same policy for a seed eval that can't provide the refs every composite is divided by.
  const seedRefsOrAbort = (byModel, what) => {
    try { return seedRefs(byModel, models, formula, what); } catch (e) { return abortRun(e.message); }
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
    Object.assign(refByModel, seedRefsOrAbort(seedRaw.byModel, `the training suite (${suiteName})`));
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
    Object.assign(refByModel, seedRefsOrAbort(seedRaw.byModel, `the training suite (${suiteName})`));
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
  const valSeedRaw = await scoreAcrossModels(seedHash, val, null).catch(bailOnPartial);
  const valRefByModel = seedRefsOrAbort(valSeedRaw.byModel, `the validation suite (${valName})`);
  const valSeed = (() => { // the same evaluation, now normalized — a DB read, so a partial eval isn't re-run
    const byModel = Object.fromEntries(models.map((m) => {
      const { evalId } = valSeedRaw.byModel[m];
      return [m, { ...scoreEvaluation(db, cfg, evalId, valRefByModel[m], formula), evalId }];
    }));
    return { byModel, avg: averageScores(Object.values(byModel)) };
  })();

  // Paired per-task deltas of one validation eval against another (pipeline §2, noise.js): the same task
  // under the same model, so task difficulty cancels and what spreads is replicate noise. DB reads only.
  // null when there is nothing to pair, including an eval against itself.
  function pairedVal(candByModel, baseByModel) {
    const usable = models.filter((m) => {
      const a = candByModel?.[m]?.evalId, b = baseByModel?.[m]?.evalId;
      return a && b && a !== b;
    });
    const rows = (byModel) => Object.fromEntries(usable.map((m) => [m, perTaskScores(db, cfg, byModel[m].evalId, valRefByModel[m], formula)]));
    return pairedTaskDeltas(rows(candByModel), rows(baseByModel));
  }

  // A genome's VALIDATION scores, the only scale the search ranks on. The composite is anchored to the
  // seed: seed composite + mean paired per-task delta vs the seed. With every cell complete that IS the
  // plain aggregate; when cells failed, the aggregate silently drops the lost tasks, so a skill whose hard
  // tasks crashed would outrank an identical one. One evaluation per genome per process (the Map); a
  // genome this process hasn't scored is a cache hit in the store.
  const valScored = new Map([[seedHash, valSeed]]);
  async function valOf(hash) {
    if (!valScored.has(hash)) {
      const cs = await scoreAcrossModels(hash, val, valRefByModel);
      const vsSeed = pairedVal(cs.byModel, valSeed.byModel);
      valScored.set(hash, vsSeed ? { ...cs, avg: { ...cs.avg, composite: valSeed.avg.composite + vsSeed.mean } } : cs);
    }
    return valScored.get(hash);
  }

  // Round 0 is an accepted attempt like any other, so the champion rule needs its validation composite too.
  {
    const s0 = attempts.find((a) => a.round === 0);
    db.setAttemptOutcome(runId, 0, { scores: { eval: s0.eval, cost: s0.cost, steps: s0.steps, composite: s0.composite }, accepted: true, valComposite: valSeed.avg.composite });
    attempts = db.attemptsFor(runId);
  }
  reportResolution();

  // What this validation suite can and cannot see, said once before the search starts spending on it.
  function reportResolution() {
    const cells = models.map((m) => {
      const byTask = new Map();
      for (const c of db.cellsFor(valSeed.byModel[m].evalId)) {
        if (c.condition !== "skill" || c.status !== "complete") continue;
        const v = composite({ eval: cellMeanScore(c), cost: cellCost(c, cfg), steps: c.steps }, valRefByModel[m], formula);
        if (v != null) (byTask.get(c.task) ?? byTask.set(c.task, []).get(c.task)).push(v);
      }
      return [...byTask.values()];
    });
    const nTasks = Math.max(...cells.map((t) => t.length));
    const few = nTasks < MIN_VAL_TASKS ? `only ${nTasks} validation task${nTasks === 1 ? "" : "s"} (${MIN_VAL_TASKS}+ recommended)` : null;
    const r = nullEffectSE(cells);
    console.log("");
    if (!r) {
      console.log(`validation resolution: unknown — one replicate per task shows no replicate noise; the gate can only estimate it from the spread across tasks`);
      if (few) console.warn(`  ⚠ ${few}: expect most edits to read as ties.`);
      return;
    }
    // The band a round-1 comparison will face, and the true effect that clears it ~84% of the time (one
    // SE beyond the band's edge).
    const band = gateZ > 0 ? tMultiplier(gateZ, Math.max(1, nTasks - 1)) * r.se : 0;
    const detectable = band + r.se;
    console.log(
      `validation resolution: two evals of the SAME skill differ by about ±${f4(r.se)} composite (1 SE, ${nTasks} tasks × ${replicates} replicates)` +
        (gateZ > 0 ? ` — deltas within ±${f4(band)} are ties; an edit must be truly better by about ${f4(detectable)} to be called a win reliably` : ` — gateZ=0: no noise band, so deltas of that size are decided by luck`)
    );
    if (few || detectable > MAX_DETECTABLE) {
      console.warn(`  ⚠ ${[few, detectable > MAX_DETECTABLE ? `an effect smaller than ${f4(detectable)} is hard to tell from noise` : null].filter(Boolean).join("; ")}. More validation tasks help most, then more replicates; until then read ties as "unknown", not "harmless".`);
    }
  }

  const incumbentFrom = (rows) => {
    const e = incumbentAttempt(rows);
    return e ? { round: e.round, candidateHash: e.candidate_hash, scores: { eval: e.eval, cost: e.cost, steps: e.steps, composite: e.composite } } : null;
  };
  const settledAttempts = generationRecovery
    ? attempts.filter((a) => a.round < generationRecovery.round)
    : attempts;
  let incumbent = incumbentFrom(settledAttempts);
  // Per-model breakdown of the incumbent for the agent briefing (cache hits → no spend).
  let incumbentByModel = incumbent ? (await scoreAcrossModels(incumbent.candidateHash, suite, refByModel).catch(bailOnPartial)).byModel : {};
  // The incumbent's VALIDATION scores. Re-derived from the cached val eval on start/resume (no spend).
  let incumbentVal = incumbent ? await valOf(incumbent.candidateHash).catch(bailOnPartial) : null;
  let startRound = generationRecovery?.round ?? (attempts[attempts.length - 1].round + 1);
  if (generationRecovery) console.log(`resuming incomplete ${strategy.id} generation ${generationRecovery.round} (${generationRecovery.rows.length} persisted sibling row(s))`);

  // The spread of every earlier comparison in the run — what noise.js pools with a candidate's own spread
  // once there are enough of them. Each earlier candidate holding COMPLETE val evals under THIS process's
  // cache fingerprint is paired against the genome it was mutated from: the incumbent it faced
  // (greedy/branching) or its pool parent (population). Variance is taken around the comparison's own
  // mean, so a genuine effect drops out and only noise pools. Pure DB reads (evaluationFor can never
  // trigger an eval), recomputed each round: no incremental state, so a live run and a resume build the
  // identical list.
  function valNoisePool(uptoRound) {
    const valFp = suiteFingerprints[valName];
    const evalsOf = (hash) => {
      const byModel = {};
      for (const m of models) {
        const e = db.evaluationFor({ genomeHash: hash, model: m, replicates, suiteId: val.suiteId, split: val.split, evalFingerprint: valFp });
        if (e?.status === "complete") byModel[m] = { evalId: e.id };
      }
      return byModel;
    };
    const out = [];
    const seen = new Set(); // a re-submitted identical genome reuses the same cached evals: count it once
    for (const a of db.attemptsFor(runId)) {
      if (!a.candidate_hash || !a.parent_hash || !(a.round > 0 && a.round < uptoRound)) continue;
      const key = `${a.candidate_hash}::${a.parent_hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const d = pairedVal(evalsOf(a.candidate_hash), evalsOf(a.parent_hash));
      const variance = sampleVariance(d?.ds);
      if (variance != null) out.push({ variance, df: d.n - 1 });
    }
    return out;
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
    const cs = await scoreAcrossModels(cand.parentHash, suite, refByModel).catch(bailOnPartial);
    const rec = db.attemptsFor(runId).find((a) => a.candidate_hash === cand.parentHash);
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
      const cs = await scoreAcrossModels(h, suite, refByModel).catch(bailOnPartial); // cache hit — pool members are already evaluated
      refEvidence.push({ hash: h, scores: cs.avg, failures: failureEvidence(cs.byModel) });
    }
    const solveRows = solveEnabled ? db.bestSolutions(runId) : null;
    // Author-from-scratch frame: the genome this candidate mutates has an EMPTY SKILL.md body (the
    // --scratch stub, or a re-mutate of it after rejected rounds). Detected from the parent itself —
    // not the scratch flag — so the briefing flips back to "improve" the moment a body exists.
    let authorFromScratch = false;
    try { authorFromScratch = skillBody(genomeDir(cand.parentHash)) === ""; } catch { /* pruned/odd genome — default to the improve frame */ }
    const parentDir = genomeDir(cand.parentHash);
    const writeBriefing = (repair) => fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), basis.subject, basis.byModel, models, {
      failures: failureEvidence(basis.byModel), formula, strategyHint: briefingHint,
      meta: db.runById(runId)?.meta_md ?? null, gatedOnValidation: true,
      solve: solveRows, mutatorModel, goal, description: skillDesc,
      subjectIsParent: basis.subjectIsParent, refEvidence: refEvidence.length ? refEvidence : null,
      authorFromScratch, poolSize: strategy.id === "population" ? Math.max(1, Number(strategyOpts.pool ?? 4)) : null,
      refByModel, repair,
    }));
    writeBriefing(false);
    // Each mutate invocation gets a fresh CONTAINER (mutate.js stages skill/ + read-only refs/solve/
    // briefing copies into it — the agent's whole visible world). The critic and the commit read the
    // skill subdir (m.dir); a retry re-stages a sibling container rooted at the previous attempt's
    // skill dir, so the agent continues from its own broken output.
    let containerDir = outDirBase;
    let base = parentDir;
    const refDirs = (cand.refHashes ?? []).map((h) => genomeDir(h));
    // Ambient evidence/history/tasks material (the briefing's "On demand" paths). Assembled once and
    // re-staged into each retry's fresh sibling container. Best-effort: a failure here degrades to
    // staging less, never to failing the round.
    let staged = [];
    try { staged = assembleStagedFiles({ db, suite, runId, basis, models, replicates, formula, refHashes: cand.refHashes ?? [], refByModel }); } catch { staged = []; }
    let feedback = null;
    let first = null; // the change as its author described it; a repair must not overwrite that
    let m, refs;
    for (let attempt = 0; ; attempt++) {
      m = await mutate(base, containerDir, { historyFile: BRIEFING_FILE, model: mutatorModel, launcher, timeoutMs: mutateTimeoutMs, heartbeatMs: mutateHeartbeatMs, feedback, refs: refDirs, solveTranscripts: solveRows ?? [], staged });
      if (first) m = { ...m, ...first, summary: first.summary && `${first.summary}${m.ok ? ` (+ structural fix: ${m.summary ?? "no summary"})` : ""}` };
      if (!m.ok) break;
      try { restoreFrontmatter(m.dir, parentDir, { authored: authorFromScratch }); } catch { /* pruned/odd genome — the critic has the last word */ }
      refs = checkReferences(m.dir, { parentDir });
      if (refs.ok || attempt >= criticRetries) break;
      const why = refs.broken.map(describeProblem).join("; ");
      console.log(`  structural check failed — asking the mutator to fix in-context (try ${attempt + 1}/${criticRetries}): ${why}`);
      first ??= { summary: m.summary, reasoning: m.reasoning, objective: m.objective };
      feedback =
        `Your previous edit left ${refs.broken.length} structural problem(s): ${why}.\n\n` +
        `Your previous change was: ${first.summary ?? "(not described)"}${first.reasoning ? `\nReason: ${first.reasoning}` : ""}\n\n` +
        `The files in your working directory ARE that previous attempt. Fix EVERY problem listed, keep the change ` +
        `itself, and make only the structural repair: do not add another improvement. Never leave a pointer to a ` +
        `file that does not exist.`;
      writeBriefing(true);
      base = m.dir;
      containerDir = `${outDirBase}.fix${attempt + 1}`;
    }
    return { m, refs, candidateDir: m.dir };
  }

  // buildOne, plus the rule against paying twice for one idea: a candidate that is byte-identical to its
  // parent or to a skill already scored in this run gets ONE more try, told what it repeated. Returns
  // buildOne's result with `committed`, and `twin` when the second try was a repeat as well. A genome whose
  // evaluation never completed is not a twin: asking for it again is how that evaluation resumes.
  async function buildDistinct(cand, outDirBase, briefingHint, sequence, round) {
    let hint = briefingHint;
    for (let attempt = 0; ; attempt++) {
      const built = await buildOne(cand, attempt ? `${outDirBase}.retry` : outDirBase, hint);
      if (!built.m.ok || !built.refs.ok) return built;
      built.committed = commitGenome(built.candidateDir);
      const { hash } = built.committed;
      const isParent = hash === cand.parentHash;
      const row = db.attemptsFor(runId).find((a) => a.candidate_hash === hash && !(a.round === round && (a.sequence ?? 0) === sequence) && !NEVER_SCORED.test(a.note ?? ""));
      if (!isParent && !row) return built;
      if (attempt) return { ...built, twin: { isParent, id: row && attemptId(row) } };
      const what = isParent ? "left the skill exactly as you received it"
        : `produced a skill byte-identical to round ${attemptId(row)} (${row.round > 0 && row.accepted == null ? "another candidate of this round" : `${historyLabel(row)}${row.d_composite != null ? `, train Δcomposite ${sd(row.d_composite)}` : ""}`})`;
      console.log(`  the change ${what} — asking for a different one`);
      hint = `${briefingHint ? `${briefingHint}\n\n` : ""}Your previous try this round ${what}, so it was discarded without scoring. Make a materially different change.`;
    }
  }

  // The training tasks' own text, for the copied-material note. Read once; TRAIN only.
  let trainTexts = null;
  function copiedTrainingText(cand, hash) {
    try {
      trainTexts ??= taskTexts(suite, suite.dir);
      return memoNote(memorisedText({ parentDir: genomeDir(cand.parentHash), candidateDir: genomeDir(hash), tasks: trainTexts }));
    } catch { return null; }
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
      const setup = [
        "# How attempts are scored and selected",
        `${maximizeSentence(formula)} Each genome is scored on ${suite.tasks.length} training and ${val.tasks.length} validation tasks, ${replicates} replicate${replicates === 1 ? "" : "s"} each${models.length > 1 ? `, averaged over ${models.length} eval models` : ""}. Validation decides; the training scores are the evidence below.`,
        `Search strategy: ${strategy.label}. ${strategy.description}`,
        strategy.id === "population" ? "Selection: a child survives while it ranks in the pool; its note also compares it with its own parent." : "Selection: a candidate is kept unless it is decisively worse than the incumbent or than the best skill so far, so a kept TIE is not evidence that its edit helped.",
      ].join("\n");
      const table = taskTable({ db, suite, runId, models, replicates });
      fs.writeFileSync(historyFile, renderHistoryForMeta(db.attemptsFor(runId), formula, { setup, table, refByModel }));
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
    // The spread of the run's earlier comparisons (valNoisePool), shared by every candidate this round —
    // siblings don't feed each other's band, so the statistic is order-independent within a generation.
    const noisePool = gateZ > 0 ? valNoisePool(r) : [];
    // The best skill kept so far, when kept ties have moved the incumbent off it: the gate also refuses a
    // candidate decisively below THIS one, so a chain of ties can't walk the search downhill (gate.js).
    // Population needs no anchor — its pool never evicts its best member.
    const best = strategy.id === "population" || !(gateZ > 0) ? null : championAttempt(db.attemptsFor(runId).filter((a) => a.round < r));
    const anchor = best && best.candidate_hash !== incumbent.candidateHash
      ? { round: best.round, val: await valOf(best.candidate_hash).catch(bailOnPartial) }
      : null;
    // Strategy decides what to mutate this round (greedy: 1 candidate; branching: K; population: M
    // rank-picked from pool with per-child crossover). All strategies see the same ctx shape.
    const ctx = {
      runId, round: r, incumbent, incumbentByModel, refByModel, formula, models, minImprovement, gateZ,
      // The incumbent's VALIDATION scores — the scale strategies rank on (results[].scored is
      // validation). incumbent.scores stays TRAIN (display/briefing); population seeds its pool
      // from this so the seed entry is comparable to children inserted with validation composites.
      incumbentGateScores: incumbentVal?.avg ?? null,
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
        // The hint describes the parents, which just came from the row instead of this re-planned round.
        ...(strategy.candidateHint ? { briefingHint: strategy.candidateHint({ index: i, total: plan.candidates.length, round: r, refHashes }) } : {}),
      };
    }
    const isMulti = plan.candidates.length > 1;
    const versus = strategy.id === "population" ? " vs its parent" : "";
    const results = [];
    const rSiblings = [];  // { objective, summary, label } of this round's earlier candidates

    for (let i = 0; i < plan.candidates.length; i++) {
      const cand = plan.candidates[i];
      const outDir = path.join(WORK_DIR, isMulti ? `round-${r}.c${i}` : `round-${r}`);
      // Splice prior sibling summaries into this candidate's hint. The strategy may own the framing
      // (branching: the first successful attempt's summary is the ROUND OBJECTIVE all later attempts
      // re-implement); the default framing is divergent — see what was tried, produce something
      // different ("diversity without temperature": even a temperature-locked mutator diversifies
      // when it can SEE what it just tried).
      let hint = cand.briefingHint;
      if (isMulti && i > 0 && rSiblings.length) {
        hint = (hint ?? "") + (typeof strategy.siblingContext === "function"
          ? strategy.siblingContext(rSiblings)
          : "\n\nSiblings this round so far (not scored yet; make a different change):\n" + rSiblings.map((s) => `- ${s.label}: ${s.summary} (diff: ../history/round-${s.label}.diff)`).join("\n"));
      }
      const label = isMulti ? `round ${r}.c${i}` : `round ${r}`;
      const prior = priorBySequence.get(i);
      const terminalPrior = prior && (
        !prior.candidate_hash
        || NEVER_SCORED.test(prior.note ?? "")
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
        if (stoppedByOutage(prior)) db.setAttemptOutcome(runId, r, i, { accepted: null, note: "" });
        console.log(`\n${label}: reusing committed candidate ${committed.hash.slice(0, 12)} from interrupted generation`);
      } else {
      // Row-first for the MUTATE phase too: open this candidate's card as 'mutating' the moment the
      // agent starts, so the dashboard always shows work in progress (previously the card only
      // appeared at mutate-end, leaving minutes of invisible activity). Every downstream path —
      // success, mutate failure, critic failure, no-op — REPLACEs this row via recordAttempt's
      // INSERT OR REPLACE; a crash leaves it for clearStaleMutating at the next loop start. The
      // briefing renderers filter it out, so the agent never sees its own placeholder.
      db.recordAttempt({ runId, round: r, sequence: i, candidateHash: null, parentHash: cand.parentHash, refHashes: cand.refHashes, accepted: null, note: "mutating", siblingGroup: cand.siblingGroup, strategyRole: cand.role });
      const built = await buildDistinct(cand, outDir, hint, i, r);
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
      committed = built.committed;
      if (built.twin && !built.twin.isParent) {
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `duplicate of round ${built.twin.id} — byte-identical skill, not scored again`, siblingGroup: cand.siblingGroup, strategyRole: cand.role });
        console.log(`\n${label}: REJECTED — the same skill as round ${built.twin.id}, twice in a row`);
        results.push({ ok: false });
        continue;
      }
      if (committed.hash === cand.parentHash) {
        // The row's scores are the genome's own, i.e. its parent's — not the incumbent's, which for a
        // population child is usually a different skill.
        const { subject } = await evidenceBasis(cand);
        db.recordAttempt({ runId, round: r, sequence: i, candidateHash: committed.hash, parentHash: cand.parentHash, refHashes: cand.refHashes, summary: m.summary, reasoning: m.reasoning, scores: subject.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change", siblingGroup: cand.siblingGroup, strategyRole: cand.role });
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
      if (m.summary) rSiblings.push({ objective: m.objective ?? null, summary: m.summary, label: attemptId({ round: r, sequence: i }) });
      const copied = copiedTrainingText(cand, committed.hash);
      if (copied) console.log(`  advisory: ${copied}`);

      // VALIDATION runs first and is the only input to ranking + KEEP/REJECT. Training is deferred
      // until after strategy integration, so rejected candidates do not consume train cells.
      // Validation is normalized to the seed's val refs and paired against the genome this candidate was
      // mutated from: the incumbent (greedy/branching) or the pool parent (population) — against the pool
      // leader, a child that improved on a weaker parent would be logged as a regression.
      // A candidate whose eval settles below minEvalCompleteness (even after the evaluator's orphan
      // sweep + retry) is not scoreable: reject the ROUND — unlike a seed/baseline eval this must not
      // abort the run; the incumbent stands and the partial eval resumes if that genome is requested again.
      // An outage is the exception (stopForOutage).
      let vcs;
      try {
        vcs = await valOf(committed.hash);
      } catch (err) {
        if (!(err instanceof EvalIncompleteError)) throw err;
        if (err.info?.outage) stopForOutage(err, r, i);
        db.setAttemptOutcome(runId, r, i, { accepted: false, note: `eval incomplete (${err.info?.complete ?? "?"}/${err.info?.total ?? "?"} cells complete) — candidate not scoreable this round` });
        console.log(`\n${label}: ERROR — ${err.message}`);
        results.push({ ok: false });
        continue;
      }
      const parentVal = await valOf(cand.parentHash).catch(bailOnPartial);
      const own = pairedVal(vcs.byModel, parentVal.byModel);
      // Every delta is a paired mean over the tasks both evals completed, so the per-metric lines
      // decompose the composite one exactly. Strategy-facing fields carry VALIDATION; train/display
      // fields are attached only if the strategy selects this candidate below.
      const valDeltas = own?.means ?? Object.fromEntries(["eval", "cost", "steps", "composite"].map((k) => [k, vcs.avg[k] - parentVal.avg[k]]));
      const paired = pooledPaired(own, noisePool);
      const vsBest = anchor ? pooledPaired(pairedVal(vcs.byModel, anchor.val.byModel), noisePool) : null;
      console.log(`\n${label} (${committed.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
      console.log(`    validation composite ${f4(vcs.avg.composite)} (${sd(valDeltas.composite)}${versus}) ← ${strategy.id === "population" ? "pool ranking" : "ranking + KEEP/REJECT gate"}`);
      const reading = compareVerdict(paired, { minImprovement, gateZ });
      if (reading) console.log(`    vs ${strategy.id === "population" ? "its parent" : "the incumbent"}: ${reading.verdict.toUpperCase()} — ${reading.stats}`);
      const bestReading = compareVerdict(vsBest, { gateZ });
      if (bestReading) console.log(`    vs the best kept skill (round ${anchor.round}): ${bestReading.verdict.toUpperCase()} — ${bestReading.stats}`);
      results.push({
        ok: true,
        cand: committed,
        parentHash: cand.parentHash,
        scored: vcs,
        deltas: valDeltas,
        paired,
        anchor: vsBest && { ...vsBest, round: anchor.round },
        m,
        label,
        trainingLabel: isMulti ? `c${i} training` : "training",
        copied,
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
      for (const { kept, index, result: res } of selected) {
        try {
          console.log(`    ${res.label}: ${kept ? "selected by validation; running training evidence" : "rejected; running training evidence for the change history"}`);
          const cs = await scoreAcrossModels(res.cand.hash, suite, refByModel);
          const s = cs.avg;
          const base = (await evidenceBasis(res)).subject.scores; // same baseline as the validation deltas
          res.displayScored = cs;
          res.displayDeltas = {
            eval: s.eval - base.eval,
            cost: s.cost - base.cost,
            steps: s.steps - base.steps,
            composite: s.composite - base.composite,
          };
          logRound(r, res.trainingLabel, cs, res.displayDeltas);
        } catch (err) {
          if (!(err instanceof EvalIncompleteError)) throw err;
          if (err.info?.outage) stopForOutage(err, r, index);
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
      // data) — then the strategy's own note: the gate's verdict, or why a sibling/pool rival won.
      const noteMetrics = activeMetrics(formula);
      const detail = ["eval", "cost", "steps"]
        .filter((x) => noteMetrics.has(x) && res.deltas[x] != null)
        .map((x) => `Δ${x} ${sd(res.deltas[x])}`)
        .join(", ");
      const note = `validation Δcomposite ${sd(res.deltas.composite)}${versus}${detail ? ` (${detail})` : ""}${k.note ? ` — ${k.note}` : ""}`;
      const outcomeNote = (res.trainingError
        ? `${note}; ${k.kept ? "selected by validation, but training evidence was incomplete, so the candidate was excluded" : "training evidence incomplete"}`
        : note) + (res.copied ? `; ${res.copied}` : "");
      db.setAttemptOutcome(runId, r, k.index, { scores: res.displayScored?.avg, deltas: res.displayDeltas, valComposite: res.scored.avg.composite, accepted: k.kept, note: outcomeNote, poolSnapshot: snap });
    }
    // Update the incumbent from the strategy's chosen winner. For population the winner might be a
    // pool member from a prior generation — resolve its scores via attemptsFor lookup in that case.
    const moved = !!outcome.incumbentHash && outcome.incumbentHash !== incumbent.candidateHash;
    if (moved) {
      const winnerRes = results.find((r) => r.ok && r.cand?.hash === outcome.incumbentHash);
      if (winnerRes) {
        // Display/briefing scores = TRAIN; the next round's gate baseline = VALIDATION.
        incumbent = { round: r, candidateHash: winnerRes.cand.hash, scores: winnerRes.displayScored.avg };
        incumbentByModel = winnerRes.displayScored.byModel;
        incumbentVal = winnerRes.scored;
      } else {
        // Population fell back to an older pool member — re-derive its scores from the DB, and the
        // gate baseline from the cached val eval (no spend) so the next round pairs against the
        // right validation eval.
        const rec = db.attemptsFor(runId).find((a) => a.candidate_hash === outcome.incumbentHash);
        if (rec) {
          incumbent = { round: rec.round, candidateHash: rec.candidate_hash, scores: { eval: rec.eval, cost: rec.cost, steps: rec.steps, composite: rec.composite } };
          incumbentByModel = (await scoreAcrossModels(rec.candidate_hash, suite, refByModel).catch(bailOnPartial)).byModel;
          incumbentVal = await valOf(rec.candidate_hash).catch(bailOnPartial);
        }
      }
    }
    if (moved || results.some((r) => r.ok)) {
      const word = strategy.id === "population" ? (moved ? "NEW POOL LEADER" : "POOL LEADER UNCHANGED") : moved ? "KEEP" : "REJECT";
      console.log(`  ${word}${outcome.note ? ` — ${outcome.note}` : ""}`);
    }

    // Periodic meta-skill update (pipeline §3) — after the round settles, so the freshest
    // verdict is part of the log the lessons are re-derived from.
    if (metaSkillEvery > 0 && r % metaSkillEvery === 0) await refreshMetaSkill(r);
  }

  // The run's result. The champion is the best kept skill (champion.js); the search incumbent is where the
  // next round would continue from, which kept ties can leave slightly below it. The test suite is NEVER
  // evaluated by the loop — testing is on-demand (the dashboard's "Run test" button / `run.mjs
  // --test-run`), so the mutation spend and the test spend stay separate and a test measurement only
  // happens when you ask for one.
  const champ = championAttempt(db.attemptsFor(runId));
  const champVal = await valOf(champ.candidate_hash).catch(bailOnPartial);
  console.log(`\nchampion: round ${champ.round} ${champ.candidate_hash.slice(0, 12)}  composite ${f4(champ.composite)} (eval ${f4(champ.eval)}, cost ${f4(champ.cost)}, steps ${f4(champ.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidate_hash)}`);
  console.log(`validation suite ${valName} (gate): champion validation composite ${f4(champVal.avg.composite)} (eval ${f4(champVal.avg.eval)}, cost ${f4(champVal.avg.cost)}, steps ${f4(champVal.avg.steps)})`);
  console.log(incumbent.candidateHash === champ.candidate_hash
    ? `search incumbent: the champion itself`
    : `search incumbent: round ${incumbent.round} ${incumbent.candidateHash.slice(0, 12)}  validation composite ${f4(incumbentVal?.avg?.composite)} — a tie kept after the champion; more rounds continue from here`);
  if (champ.candidate_hash === seedHash) {
    console.log(`champion vs seed: the seed itself — no kept change scored above it on validation`);
  } else {
    const gain = pooledPaired(pairedVal(champVal.byModel, valSeed.byModel), gateZ > 0 ? valNoisePool(Infinity) : []);
    const se = gain?.se != null ? ` ± ${f4(gain.se)} (1 SE)` : "";
    const proven = compareVerdict(gain, { gateZ })?.verdict === "tie" ? " — within noise: no demonstrated improvement over the seed" : "";
    if (gain) console.log(`champion vs seed on validation: Δcomposite ${sd(gain.mean)}${se}, paired over ${gain.n} task${gain.n === 1 ? "" : "s"}${proven}`);
    const scored = new Set(db.attemptsFor(runId).filter((a) => a.val_composite != null).map((a) => a.candidate_hash)).size;
    console.log(`  the champion was SELECTED on this validation data (the best of ${scored} skills scored on it), so this gain is optimistic; the test suite is the unbiased measure`);
  }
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
