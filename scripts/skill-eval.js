// The ONE coupling point to the skill-eval tester (a separate system we drive as a tool/library).
// Everything the mutator needs from skill-eval is imported here and re-exported, so the rest of the
// mutator never reaches into skill-eval's module layout directly. skill-eval is located via
// SKILL_EVAL_HOME, defaulting to the sibling checkout at ../Skills/skill-eval.
//
// We import skill-eval's PUBLIC functions only (the same ones its own run.js composes) — we never
// modify skill-eval. Its eval artifacts (sessions + index.db) live under SKILL_EVAL_DATA_DIR; set
// that env var to isolate a run (the mutator's genomes + ledger live under the same DATA_DIR).

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_EVAL_HOME = process.env.SKILL_EVAL_HOME
  ? path.resolve(process.env.SKILL_EVAL_HOME)
  : path.resolve(__dirname, "..", "..", "Skills", "skill-eval");

const mod = (f) => pathToFileURL(path.join(SKILL_EVAL_HOME, "scripts", f)).href;

// session: content hashing (genome == skill_hash) + the session preparer the cells build from.
export const { hashTree, prepareSession } = await import(mod("session.js"));
// db: the query store (we open skill-eval's index.db and use its readers; we add NO methods to it).
export const { openDb } = await import(mod("db.js"));
// the build + test + reindex + retention pipeline run.js composes — reused verbatim by eval.js.
export const { runBuilds } = await import(mod("builds.js"));
export const { runTests } = await import(mod("eval-runner.js"));
export const { reindexSession, reconcileAbandoned } = await import(mod("reindex.js"));
export const { retainSession } = await import(mod("retention.js"));
// config: the eval matrix + pricing (NOT the mutator's own config) and the data-dir locations.
export const { loadConfig: loadEvalConfig, withOverrides, baselineMaxAgeIso, DATA_DIR, DB_PATH, SESSIONS_DIR } =
  await import(mod("config.js"));
// metrics: query-time COST + per-cell mean score (we replicate the baseline-fill in fitness.js).
export const { cellCost, cellMeanScore, cellEffort } = await import(mod("metrics.js"));
// suite loader: resolves a suite dir's manifest (suiteId + split + tasks) for completeSessionFor.
export const { loadSuite } = await import(mod("suite.js"));
