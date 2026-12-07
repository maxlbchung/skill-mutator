// The mutator's own config + data-dir locations (design §5, §8). Replaces the import of skill-eval's
// config.js: paths now point at the mutator's unified store (mutator.db, genomes/, evals/), and the
// merged config carries the mutator knobs PLUS the eval pricing/maxTurns/concurrency and the sandbox
// block. DATA_DIR is redirected by SKILL_EVAL_DATA_DIR (kept for run.mjs / experiment isolation).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

// Precedence: SKILL_EVAL_DATA_DIR (per-launch isolation) > config.json "dataDir" (the active
// store) > ./data. data/ is a CONTAINER of stores (data/<name>/mutator.db); config.json names
// the active one so nothing ever creates a store at the container root.
function configuredDataDir() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")).dataDir || null; }
  catch { return null; }
}
export const DATA_DIR = process.env.SKILL_EVAL_DATA_DIR
  ? path.resolve(process.env.SKILL_EVAL_DATA_DIR)
  : path.resolve(PROJECT_ROOT, configuredDataDir() ?? "data");
export const DB_PATH = path.join(DATA_DIR, "mutator.db");
export const GENOMES_DIR = path.join(DATA_DIR, "genomes");
export const EVALS_DIR = path.join(DATA_DIR, "evals"); // per-evaluation transient cell artifacts
export const WORK_DIR = path.join(DATA_DIR, "mutator-work"); // mutate candidate scratch
export const BRIEFING_FILE = path.join(DATA_DIR, ".briefing.md");
// Solve-phase artifacts (scripts/solve.js): data/solve/<runId>/attempt-<k>/ — the mutator model's own
// graded rollouts on the train tasks. NEVER pruned: every mutate stages read-only COPIES of these
// transcripts into its container (../solve/, mutate.js) for the agent to Read on demand, for the
// whole life of the run; the originals also back the dashboard's solve view.
export const SOLVE_DIR = path.join(DATA_DIR, "solve");

// Pricing defaults (copied from skill-eval's config.json @ f5fa677 — design §12 "copy skill-eval's
// block; validate on load"). Used by cost.js. Overridable via config.json `pricing`.
const DEFAULT_PRICING = {
  weights: { input: 1.0, cacheCreation: 1.25, cacheRead: 0.1, output: 5.0 },
  inputPerMTok: {
    "claude-opus-4-8": 15.0,
    "claude-sonnet-4-6": 3.0,
    "claude-haiku-4-5-20251001": 1.0,
  },
};

const DEFAULTS = {
  model: "claude-haiku-4-5-20251001",
  mutatorModel: "claude-opus-4-8",
  replicates: 5,
  rounds: 8,
  maxTurns: 50,
  concurrency: 6,
  // Per-build-cell watchdog. The supervisor has no wall-clock timeout of its own, so the launcher
  // watches stream.jsonl: buildTimeoutMs is the initial silence budget and buildHeartbeatMs is the
  // idle budget once the agent starts streaming.
  buildTimeoutMs: 600000,
  buildHeartbeatMs: 300000,
  // Per-mutate budget in ms. mutateTimeoutMs is the INITIAL grace (before the mutator's transcript first
  // grows); mutateHeartbeatMs is the smaller IDLE timeout that takes over once it starts streaming, reset
  // on every transcript write (see sandbox/watchdog.js). So a mutator that keeps making progress runs as
  // long as it needs, while a SILENT/stalled one is killed ~heartbeat after its last output instead of
  // burning the whole initial budget — the observed failure was an agent that emitted nothing for the full
  // 5 min and got killed only at the flat deadline. A too-tight heartbeat surfaces as `mutate timed out`
  // REJECTs that waste a round — raise it then. Overridable by --mutate-timeout-ms / --mutate-heartbeat-ms
  // or SKILL_EVAL_MUTATE_TIMEOUT_MS / SKILL_EVAL_MUTATE_HEARTBEAT_MS.
  mutateTimeoutMs: 600000,
  mutateHeartbeatMs: 180000,
  // How many times a broken-reference candidate is handed back to the mutator to fix in-context before
  // the round is abandoned (loop.js critic-retry loop). Overridable per run with --critic-retries or
  // SKILL_EVAL_CRITIC_RETRIES.
  criticRetries: 2,
  // Minimum fraction of an evaluation's cells that must COMPLETE for its score to count. An eval
  // settling below this (after the evaluator's automatic orphan-sweep + one retry of failed cells)
  // raises EvalIncompleteError instead of quietly averaging the survivors — the observed failure was
  // a 5-of-30-cell val eval becoming a run's seed baseline. The partial eval stays resumable.
  minEvalCompleteness: 0.9,
  port: 5210,
  sandbox: "none",
  // The no-skill floor (design v3 §4): ON by default (the baseline is cheap, once-per-run, and almost
  // always wanted). When on, round 0 also evaluates the seed with the `control` condition (no skill copied
  // in) per model, giving a genome-independent reference the dashboard draws as a flat line. Report-only —
  // the optimized eval is unchanged (score.js still reads only the skill cells). Disable per-run with
  // --no-floor (or "floor": false in config.json); --floor forces it on.
  floor: true,
  // v4: score.wCost/wSteps stay as a LEGACY hint feeding defaultCompositeFrom() when no formula is
  // set — an untouched config.json reproduces today's composite byte-for-byte. `formula` is the
  // authoritative shape (a linear tree of {metric,coefficient,normalize} terms); when non-null it
  // overrides the derived default. `strategy` picks the search topology (greedy / branching /
  // population); strategyOpts carries per-strategy tuning (e.g. { "width": 3 }).
  strategy: "greedy",
  strategyOpts: {},
  formula: null,
  // Meta-skill update cadence (pipeline §3): every N rounds an agent re-reads the FULL attempt
  // log and re-writes the run's meta skill (runs.meta_md), prepended to the mutator briefing.
  // 0 = off (the default — one extra agent call per N rounds is real spend, so it's opt-in like the
  // floor). Overridable per run with --meta-skill-every. Unrelated to the solve-phase distillation.
  metaSkillEvery: 0,
  // The one-time solve phase (scripts/solve.js): before round 0, the MUTATOR model solves the train
  // tasks itself (bare task, control condition), graded by the same graders; the transcripts become
  // standing "expert demonstration" evidence in every mutation briefing. solve: null = AUTO — on for
  // --real runs, off for fake runs (a real mutator-model spend); true/false forces it either way
  // (--solve / --no-solve per run). A task below perfect retries up to solveAttempts total passes;
  // if any task's BEST score is still below solveMinScore after that, the run ABORTS ("the mutator
  // model is not capable enough") before any seed-eval spend. Set --solve-min-score per suite.
  solve: null,
  solveAttempts: 3,
  solveMinScore: 0.7,
  // score.gateZ (pipeline §2, lenient variant, pooled July 2026): the KEEP gate's noise
  // calibration. A candidate's mean PAIRED per-task composite delta must clear
  // minImprovement − t(df) · SE — SE is a robust (MAD) noise estimate pooled across the run's
  // rounds, and t(df) is the Student-t quantile for gateZ at the pooled df (wide while the pool is
  // small, converging to gateZ as evidence accumulates). A statistical tie is KEPT and only a
  // decisive loss below the floor is rejected. gateZ = 0 restores the raw
  // minImprovement gate (pre-§2 behavior).
  score: { wCost: 0.1, wSteps: 0.02, minImprovement: 0.0, gateZ: 1.0 },
  suites: {},
  // Extra folders the dashboard scans for seed skills (beyond demo/). Each entry is a dir that either
  // IS a skill (has a SKILL.md) or holds skills as direct children. Relative paths resolve from the
  // project root; absolute paths (e.g. a personal ~/.claude/skills) also work. The launcher's free-text
  // path field can still point at any skill outside these roots.
  seedRoots: [],
};

function validatePricing(pricing) {
  if (!pricing || typeof pricing !== "object") throw new Error("config: missing 'pricing'");
  if (!pricing.weights || typeof pricing.weights !== "object") throw new Error("config: missing 'pricing.weights'");
  for (const k of ["input", "cacheCreation", "cacheRead", "output"]) {
    if (typeof pricing.weights[k] !== "number" || !(pricing.weights[k] >= 0)) {
      throw new Error(`config: pricing.weights.${k} must be a number >= 0`);
    }
  }
  if (!pricing.inputPerMTok || typeof pricing.inputPerMTok !== "object") throw new Error("config: missing 'pricing.inputPerMTok'");
  // A negative rate would make spend LOWER the cost term (and so raise the composite) — reject it
  // like a negative weight rather than letting it silently invert the cost objective.
  for (const [model, rate] of Object.entries(pricing.inputPerMTok)) {
    if (typeof rate !== "number" || !(rate >= 0) || !Number.isFinite(rate)) {
      throw new Error(`config: pricing.inputPerMTok["${model}"] must be a finite number >= 0`);
    }
  }
}

// Load + merge config.json over the defaults. Pricing is validated (cost.js depends on it); the model
// in use must have a per-MTok rate. Returns a plain (frozen) object.
export function loadConfig(configPath = CONFIG_PATH) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw new Error(`${configPath} is not valid JSON: ${err.message}`);
  }
  const cfg = {
    ...DEFAULTS,
    ...raw,
    score: { ...DEFAULTS.score, ...(raw.score ?? {}) },
    strategy: raw.strategy ?? DEFAULTS.strategy,
    strategyOpts: { ...DEFAULTS.strategyOpts, ...(raw.strategyOpts ?? {}) },
    formula: raw.formula ?? null,
    pricing: raw.pricing ?? DEFAULT_PRICING,
    sandbox: raw.sandbox ?? DEFAULTS.sandbox,
    floor: raw.floor !== false, // on by default; only an explicit "floor": false disables it
    solve: typeof raw.solve === "boolean" ? raw.solve : null, // tri-state: null = auto (on for --real)
    metaSkillEvery: raw.metaSkillEvery ?? raw.distillEvery ?? DEFAULTS.metaSkillEvery, // distillEvery = accepted legacy key
    omnigent: raw.omnigent ?? null,
  };
  validatePricing(cfg.pricing);
  if (cfg.sandbox !== "none" && cfg.sandbox !== "omnigent") {
    throw new Error(`config: sandbox must be "none" or "omnigent" (got ${JSON.stringify(cfg.sandbox)})`);
  }
  return Object.freeze(cfg);
}

// Assert the chosen model has a pricing rate (cost.js returns null otherwise → cost drops out of the
// composite silently). Called by the loop once the model is resolved.
export function assertModelPriced(cfg, model) {
  if (typeof cfg.pricing.inputPerMTok[model] !== "number") {
    throw new Error(`config: pricing.inputPerMTok has no rate for model "${model}" — add it to config.json`);
  }
}
