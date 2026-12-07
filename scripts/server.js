// The mutator dashboard server (design §6, Part C). A zero-dep Node HTTP server serving the static
// SPA (webpages/) + a JSON API over the unified mutator.db. Adapts skill-eval's server.js pattern
// (serveStatic / sendJson / listenWithFallback) but the API + SPA are mutator-native: runs, the
// change history (attempts), genome lineage, and LIVE per-cell status — poll-the-DB liveness (~1s).
// On-disk artifacts (stream.jsonl / result.json / eval.log) are read straight from each evaluation's
// artifacts_dir for the drill-down (the DB indexes the bytes, it does not contain them — §5).
//
// The SPA is four pages (Home / Round Analysis / Lineage / History). This server exposes everything
// they need, all DERIVED from the DB + the genome store: a run's "skill" is the name in its seed
// genome's SKILL.md; a "skill version" is a genome hash; the optimization "baseline" is round 0 (the
// seed); the History chart treats a run as a regime, a round as an iteration, and train-vs-holdout as
// the two conditions. Home can also LAUNCH a run (spawns run.mjs), so the loop and the dashboard share
// one process model: the loop writes mutator.db, the server reads it (WAL).
//
// Launched by run.mjs --serve, or standalone: node scripts/server.js [--db <path>]

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDb, WORK_LEASE_NAME, WORK_LEASE_TTL_MS } from "./db.js";
import { championAttempt, championLineage } from "./champion.js";
import { loadConfig, DB_PATH, GENOMES_DIR, EVALS_DIR, PROJECT_ROOT } from "./config.js";
import { makeLauncher } from "./sandbox/index.js";
import { parseStreamMetrics } from "./eval/stream-metrics.js";
import { rawScores, scoreEvaluation, controlScores, composite } from "./score.js";
import { defaultCompositeFrom, evalFormula, validate as validateFormula } from "./formulas.js";
import { validateStrategyOptions } from "./strategies/index.js";
import { cellMeanScore, cellCost } from "./eval/cost.js";
import { cellDirName, replicateWidth } from "./eval/cells.js";
import { loadSuite, isSuite } from "./eval/suite.js";
import { representative } from "./webpages/lib/siblings.js";
import { validateLoadedSuite } from "./suite-contract.js";

const WEB_DIR = fileURLToPath(new URL("./webpages/", import.meta.url));

// Stale-server guard. The SPA (served fresh from disk on every request) can be NEWER than this long-running
// process, whose server-side modules were loaded once at startup — so live edits to server.js/db.js/etc.
// don't take effect until the dashboard is restarted (a recurring foot-gun). We report whether any server
// .js changed on disk since we started, so the SPA can nudge the user to restart. webpages/ is excluded
// (it's static, served fresh — never stale). Only activates once the user restarts into THIS code.
const SCRIPTS_DIR = fileURLToPath(new URL("./", import.meta.url));
const SERVER_START = Date.now();
let _mtimeCache = { at: 0, val: 0 };
function newestServerScriptMtime(dir = SCRIPTS_DIR) {
  let max = 0, entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.name === "webpages" || e.name === "node_modules") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) max = Math.max(max, newestServerScriptMtime(full));
    else if (/\.(c|m)?js$/.test(e.name)) { try { max = Math.max(max, fs.statSync(full).mtimeMs); } catch {} }
  }
  return max;
}
function serverStale() {
  const now = Date.now();
  if (now - _mtimeCache.at > 3000) _mtimeCache = { at: now, val: newestServerScriptMtime() }; // scan at most every 3s
  return _mtimeCache.val > SERVER_START + 1000; // 1s grace
}
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const TEXT_EXT = new Set([
  ".md", ".markdown", ".json", ".txt", ".js", ".mjs", ".cjs", ".ts", ".py", ".csv",
  ".tsv", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".sh", ".bash", ".html", ".css",
  ".xml", ".sql", ".env", ".gitignore",
]);

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

// ── request hygiene (pure; unit-tested in test/audit-server-*.test.mjs) ─────────
// Is `full` the directory `root` itself or strictly inside it? A plain startsWith() prefix test lets a
// sibling that shares the prefix through (genomes/abc vs genomes/abcd, webpages vs webpages-old).
export function isInside(root, full) {
  const rel = path.relative(path.resolve(root), path.resolve(full));
  return rel === "" || (rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel));
}

// A URL-supplied id that is joined into a filesystem path (genome hashes): one plain name segment —
// no separators (either slash: "\\" is a separator on Windows), no "." / ".." traversal.
export function isSafeSegment(s) {
  return typeof s === "string" && /^[A-Za-z0-9_-]+$/.test(s);
}

export function isLoopbackAddress(addr) {
  const a = String(addr ?? "");
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}
function isLoopbackHostname(h) {
  return h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
}
function hostnameOf(urlish) {
  try { return new URL(urlish).hostname.toLowerCase(); } catch { return null; }
}

// The dashboard is a localhost tool whose POST endpoints spawn processes (real-spend runs), restart the
// server, switch stores and delete runs. Refuse (a) non-loopback peers (the server listens on every
// interface, so without this anyone on the LAN could drive it), (b) a non-loopback Host header (DNS
// rebinding: evil.example resolving to 127.0.0.1 would otherwise be same-origin with us), and (c) state-
// changing requests whose Origin is another site (CSRF: a text/plain fetch/form POST needs no preflight,
// and readBody parses the JSON regardless of content-type). Non-browser clients (curl, node http.get)
// send no Origin and still work. Returns the refusal reason, or null when the request is allowed.
export function requestRejection({ method, remoteAddress, host, origin }) {
  if (!isLoopbackAddress(remoteAddress)) return "the dashboard only serves localhost";
  if (host != null && !isLoopbackHostname(hostnameOf(`http://${host}`) ?? "")) return "unexpected Host header";
  if (method !== "GET" && method !== "HEAD" && origin != null && !isLoopbackHostname(hostnameOf(origin) ?? "")) {
    return "cross-origin request refused";
  }
  return null;
}

function serveStatic(res, urlPath) {
  // Strip a leading hash route remnant; SPA assets live flat under webpages/ (incl. lib/ and pages/).
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = path.join(WEB_DIR, rel);
  if (!isInside(WEB_DIR, full)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(full, (err, buf) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(full)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(buf);
  });
}

// ── genome / skill helpers ───────────────────────────────────────────────────

// Parse the `name`/`description` from a SKILL.md YAML frontmatter block (best-effort, zero-dep). Handles
// both inline values (`description: text`) and YAML block scalars (`description: >` / `|` with the text
// on the following indented lines) — the latter collapsed to a single line for display.
function parseSkillFront(md) {
  const out = { name: null, description: null };
  const m = md.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  const block = m ? m[1] : md.slice(0, 600);
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^(name|description)\s*:\s*(.*)$/i);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (/^[>|][-+]?$/.test(val)) {
      // Block scalar: gather following more-indented (or blank) lines until a dedent, join to one line.
      const parts = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === "") { parts.push(""); continue; }
        if (!/^\s/.test(lines[j])) break;
        parts.push(lines[j].trim());
      }
      val = parts.join(" ").replace(/\s+/g, " ").trim();
    } else {
      val = val.replace(/^["']|["']$/g, "");
    }
    if (val) out[key] = val;
  }
  return out;
}

const _skillCache = new Map(); // genomeHash -> { name, description }
function skillMetaOf(genomeHash) {
  if (!isSafeSegment(genomeHash)) return { name: null, description: null };
  if (_skillCache.has(genomeHash)) return _skillCache.get(genomeHash);
  let meta = { name: null, description: null };
  try {
    meta = parseSkillFront(fs.readFileSync(path.join(genomesDir(), genomeHash, "SKILL.md"), "utf-8"));
  } catch {}
  // Genomes are immutable, so caching is safe; a missing genome stays "unknown" (don't cache nulls hard
  // in case it appears later — only cache a resolved name).
  if (meta.name) _skillCache.set(genomeHash, meta);
  return meta;
}

// A run's skill name = the name in its seed genome's SKILL.md, falling back to the seed hash prefix.
function skillNameOfRun(run) {
  const meta = skillMetaOf(run.seed_hash);
  return meta.name || (run.seed_hash ? run.seed_hash.slice(0, 10) : "(unknown skill)");
}

// The champion attempt of a run, as a thin summary — pool leader on population runs, last accepted
// otherwise (championAttempt has the full rule and its rationale).
function championOf(attempts) {
  const a = championAttempt(attempts);
  return a ? { round: a.round, hash: a.candidate_hash, eval: a.eval, composite: a.composite } : null;
}

// ── run display names ─────────────────────────────────────────────────────────
// User-given run names, stored on the run row (runs.display_name — pure display metadata, never part
// of run identity). Written over the same tiny-control-write seam as rounds_target, so a rename during
// a live run is safe (WAL; the loop never reads it). Names ride on /api/runs (enrichRun) and
// /api/run/<id> (runDetail) as `name`; set/rename/clear via POST /api/run/<id>/name.
function setRunNameAction(db, runId, name) {
  if (!db.runById(runId)) return { ok: false, error: "no such run" };
  const val = String(name ?? "").trim();
  if (val.length > 80) return { ok: false, error: "name too long (max 80 characters)" };
  db.setDisplayName(runId, val || null); // empty name = clear back to unnamed
  return { ok: true, runId, name: val || null };
}

// One run row enriched with everything the run/skill pickers need (skill name, round counts, champion).
export function roundCounts(attempts) {
  const rounds = new Map();
  for (const a of attempts) {
    const rows = rounds.get(a.round) ?? [];
    rows.push(a);
    rounds.set(a.round, rows);
  }
  return {
    total: rounds.size,
    done: [...rounds.values()].filter((rows) => rows.every((a) => a.accepted != null)).length,
    kept: [...rounds.values()].filter((rows) => rows.some((a) => a.accepted)).length,
  };
}

function enrichRun(db, run, attempts = db.attemptsFor(run.id)) {
  const counts = roundCounts(attempts);
  return {
    ...run,
    launch_json: undefined, // don't ship the full replay spec; expose only whether it's replayable
    replayable: !!run.launch_json, // can "Add rounds" resume it? (false for runs predating the feature)
    name: run.display_name ?? null,
    skill_name: skillNameOfRun(run),
    rounds_total: counts.total,
    rounds_done: counts.done,
    rounds_kept: counts.kept,
    champion: championOf(attempts),
  };
}

// ── evaluation / run roll-ups (live grid) ────────────────────────────────────

// The cell rows of an evaluation, slimmed for the live grid (status + the headline numbers).
function evalRollup(db, evalId) {
  const ev = db.evaluationById(evalId);
  if (!ev) return null;
  const cells = db.cellsFor(evalId);
  const byStatus = {};
  for (const c of cells) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
  const scored = cells.filter((c) => c.condition === "skill" && c.status === "complete" && c.total > 0);
  const evalSoFar = scored.length ? scored.reduce((a, c) => a + c.score_sum / c.total, 0) / scored.length : null;
  return {
    evalId,
    genomeHash: ev.genome_hash,
    suiteId: ev.suite_id,
    split: ev.split,
    model: ev.model,
    replicates: ev.replicates,
    status: ev.status,
    total: cells.length,
    byStatus,
    evalSoFar,
    cells: cells.map((c) => ({
      condition: c.condition,
      task: c.task,
      replicate: c.replicate,
      status: c.status,
      score_sum: c.score_sum,
      total: c.total,
      steps: c.steps,
      output_tokens: c.output_tokens,
      input_tokens: c.input_tokens,
      cache_creation_tokens: c.cache_creation_tokens,
      cache_read_tokens: c.cache_read_tokens,
    })),
  };
}

// One run, fully hydrated for the live tree/timeline: the run row, every attempt (the change history),
// and — for each attempt that produced a genome — its evaluation rollup (live cell statuses), so the
// SPA can animate per-stage progress and the optimization curve.
function runDetail(db, runId, cfg) {
  const run = db.runById(runId);
  if (!run) return null;
  const runModels = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  // For the held-out composite we reuse the loop's normalization: cost/steps are divided by the SEED's
  // TRAIN cost/steps (refByModel), so the test-suite composite is on the same footing as the train curve.
  const formula = formulaOf(run, cfg);
  const refByModel = seedTrainRef(db, cfg, run, runModels);

  // Validation machinery (runs launched with --val): the loop evaluates every candidate on the validation
  // suite too (it's the KEEP/REJECT gate), but only persists TRAIN scores on the attempt row — validation
  // scores live in the eval cache. Re-derive them here (pure DB reads, no spend), normalized to the SEED's
  // VALIDATION means (valRefByModel) exactly like the loop's gate, and cache per genome so an attempt and
  // its parent (the incumbent it was gated against) are each scored once per request.
  const valRefByModel = run.val ? seedSuiteRef(db, cfg, run, runModels, run.val) : null;
  const valScoreCache = new Map(); // genomeHash -> { eval, cost, steps, composite } | null
  const valScoresOf = (hash) => {
    if (!hash || !run.val) return null;
    if (valScoreCache.has(hash)) return valScoreCache.get(hash);
    const acc = { eval: [], cost: [], steps: [], composite: [] };
    for (const mdl of runModels) {
      const ev = db.evaluationFor({ genomeHash: hash, model: mdl, replicates: run.replicates, suiteId: run.val, evalFingerprint: suiteFpOf(run, run.val) });
      if (!ev || ev.status !== "complete") continue; // partial evals would show noisy in-flight means
      const sc = scoreEvaluation(db, cfg, ev.id, valRefByModel[mdl] ?? { cost: 1, steps: 1 }, formula);
      for (const k of Object.keys(acc)) if (sc[k] != null) acc[k].push(sc[k]);
    }
    const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : null);
    const out = acc.eval.length ? { eval: avg(acc.eval), cost: avg(acc.cost), steps: avg(acc.steps), composite: avg(acc.composite) } : null;
    valScoreCache.set(hash, out);
    return out;
  };

  const attempts = db.attemptsFor(runId).map((a) => {
    // One rollup PER eval model (multi-model runs evaluate every model on the optimization suite). All
    // models are weighted equally: `evaluations` carries every one so the timeline node + drawer show
    // per-model progress / cells; `evaluation` (singular) is just the first one, kept only for back-compat
    // with old single-model clients. Prefer the run's OPTIMIZATION suite so a genome also scored on the
    // holdout doesn't surface the wrong (holdout) cell counts.
    let evaluation = null;
    const evaluations = [];
    if (a.candidate_hash) {
      for (const mdl of runModels) {
        // Prefer the run's OPTIMIZATION (train) suite; fall back ONLY to a legacy eval that predates
        // suite_id tagging (suite_id IS NULL). The fallback must NEVER be unconstrained: an unqualified
        // lookup returns the most-recent eval of ANY suite for this genome — which, on a --val run, is
        // the VALIDATION eval (it runs after train). That both mislabels it as "train" and duplicates it
        // against the validation section below. Named non-train suites (val / holdout / test) are excluded.
        const ev =
          db.evaluationFor({ genomeHash: a.candidate_hash, model: mdl, replicates: run.replicates, suiteId: run.suite, evalFingerprint: suiteFpOf(run, run.suite) }) ||
          db.evaluationFor({ genomeHash: a.candidate_hash, model: mdl, replicates: run.replicates, suiteId: null, evalFingerprint: suiteFpOf(run, run.suite) });
        if (!ev) continue;
        const rollup = evalRollup(db, ev.id);
        evaluations.push({ model: mdl, rollup });
      }
      if (evaluations.length) evaluation = evaluations[0].rollup;
    }
    // The attempt's VALIDATION block (null when the run has no --val suite): per-model rollups (live cell
    // progress for the gate eval), the averaged scores, and deltas vs the PARENT genome's validation
    // scores — the same "candidate vs the incumbent it was gated against" comparison the loop made.
    let val = null;
    if (run.val && a.candidate_hash) {
      const valEvaluations = [];
      for (const mdl of runModels) {
        const ev = db.evaluationFor({ genomeHash: a.candidate_hash, model: mdl, replicates: run.replicates, suiteId: run.val, evalFingerprint: suiteFpOf(run, run.val) });
        if (!ev) continue;
        valEvaluations.push({ model: mdl, rollup: evalRollup(db, ev.id) });
      }
      const scores = valScoresOf(a.candidate_hash);
      const parent = valScoresOf(a.parent_hash);
      const d = (k) => (scores?.[k] != null && parent?.[k] != null ? scores[k] - parent[k] : null);
      val = {
        suiteId: run.val,
        evaluations: valEvaluations,
        eval: scores?.eval ?? null, cost: scores?.cost ?? null, steps: scores?.steps ?? null, composite: scores?.composite ?? null,
        d_eval: d("eval"), d_cost: d("cost"), d_steps: d("steps"), d_composite: d("composite"),
      };
    }
    return { ...a, accepted: a.accepted == null ? null : !!a.accepted, evaluation, evaluations, val };
  });
  return {
    run: { ...run, name: run.display_name ?? null, skill_name: skillNameOfRun(run), champion: championOf(attempts) },
    attempts,
    baseline: baselineOf(db, cfg, run, runModels, refByModel, formula),
    // The solve phase (scripts/solve.js): the mutator model's own graded rollouts on the train tasks,
    // measured once before round 0. Null when solve never ran for this run.
    solve: solveOf(db, run),
    // The on-demand test timeline (db.test_runs): the loop never evaluates the test suite; each entry
    // here is one dashboard/CLI "run test" of the then-champion. Rendered as its own strip under the
    // mutation timeline; testSuites feeds the "Run test" suite picker. `lineage` = how many distinct
    // champions the run has (seed included) — the hard cap on how many test points a session can measure.
    testRuns: testRunsOf(db, cfg, run, runModels, refByModel, formula, attempts),
    testSuites: { ...testSuiteOptions(run), lineage: championLineage(attempts).length },
    // Resume-identity verdict for the round bar's +/▶ (see resumeVerdict): 'fork' disables them
    // with the reason as the tooltip; null (unknown/running/legacy) never blocks anything.
    resume: resumeVerdict(run),
  };
}

// The solve phase's roll-up for the run page: per-task best score / attempt count / mutator-model
// spend, plus the phase status (runs.solve_status: 'running' | 'complete' | 'aborted'; null = solve
// never ran). Reads only the solutions table — solve work deliberately writes no evaluations/cells.
function solveOf(db, run) {
  const rows = db.solutionsFor(run.id);
  if (!rows.length && !run.solve_status) return null;
  const byTask = new Map();
  for (const r of rows) {
    const t = byTask.get(r.task) ?? byTask.set(r.task, { task: r.task, best: null, attempts: 0, cost: 0 }).get(r.task);
    t.attempts += 1;
    t.cost += r.cost ?? 0;
    if (r.score != null && (t.best == null || r.score > t.best)) t.best = r.score;
  }
  const tasks = [...byTask.values()].sort((a, b) => a.task.localeCompare(b.task));
  return { status: run.solve_status ?? null, tasks, totalCost: tasks.reduce((s, t) => s + t.cost, 0) };
}

// A run's composite weights: the persisted run.weights_json, falling back to the config defaults.
function parseWeights(run, cfg) {
  try { if (run.weights_json) return JSON.parse(run.weights_json); } catch {}
  return { wCost: cfg?.score?.wCost ?? 0, wSteps: cfg?.score?.wSteps ?? 0 };
}

// The run's value function in the ONE shape scoreEvaluation/evalFormula understand: the persisted v4
// formula tree when the run has one, else the legacy composite derived from the stored wCost/wSteps
// weights (defaultCompositeFrom reproduces the pre-v4 composite byte-for-byte).
function formulaOf(run, cfg) {
  try {
    if (run.formula_json) {
      const f = JSON.parse(run.formula_json);
      if (f && Array.isArray(f.terms) && f.terms.length) return f;
    }
  } catch {}
  return defaultCompositeFrom(parseWeights(run, cfg));
}

// The run's recorded eval-cache fingerprints ({suite name -> eval_fingerprint}, written by the loop at
// start/resume). Display lookups pass these to evaluationFor so a round card only attaches evaluations
// the run's own cache identity actually uses — a leftover row from an older contract or a since-edited
// suite renders as "pending remeasure" instead of prefilled values the loop is about to recalculate.
// undefined (legacy runs, suites with no record — e.g. test suites) leaves the lookup unfiltered.
function suiteFpOf(run, suiteId) {
  if (!run?.suite_fingerprints || !suiteId) return undefined;
  try { return JSON.parse(run.suite_fingerprints)[suiteId] ?? undefined; } catch { return undefined; }
}

// Per-model cost/steps reference = the SEED's eval on the given suite (what the loop normalizes every
// composite on that suite to). The loop keeps train and validation refs SEPARATE — each suite's composite
// is normalized to the seed's means on that same suite — so this helper is suite-generic.
function seedSuiteRef(db, cfg, run, runModels, suiteId) {
  const ref = {};
  for (const mdl of runModels) {
    const ev = run.seed_hash && suiteId
      ? db.evaluationFor({ genomeHash: run.seed_hash, model: mdl, replicates: run.replicates, suiteId, evalFingerprint: suiteFpOf(run, suiteId) })
      : null;
    const raw = ev ? rawScores(db, cfg, ev.id) : null;
    ref[mdl] = { cost: raw?.cost ?? 1, steps: raw?.steps ?? 1 };
  }
  return ref;
}

// The TRAIN reference (the historical name — most call sites normalize to the seed's train eval).
function seedTrainRef(db, cfg, run, runModels) {
  return seedSuiteRef(db, cfg, run, runModels, run.suite);
}

// The run's TEST TIMELINE: one entry per on-demand test run (db.test_runs — a dashboard "Run test"
// click or `run.mjs --test-run`). Each entry carries the tested champion's identity (genome + round),
// its TRAIN scores (from the attempt row, for the generalization gap at a glance), its TEST scores
// averaged across the run's models and normalized to the seed's train cost/steps (refByModel) exactly
// like the train curve, and the per-model eval rollups so a RUNNING test animates live cell progress.
// Scores are derived from the evaluations the test created — the test_runs row only records what was
// tested; re-testing the same champion+suite cache-hits the same evaluation.
function testRunsOf(db, cfg, run, runModels, refByModel, formula, attempts) {
  return db.testRunsFor(run.id).map((tr) => {
    const trained = attempts.find((a) => a.candidate_hash === tr.genome_hash);
    const replicates = tr.replicates ?? run.replicates; // per-test override; NULL = the run's own count
    const entry = {
      seq: tr.seq,
      suite: tr.suite_id,
      round: tr.round,
      hash: tr.genome_hash,
      replicates,
      status: tr.status,
      created_at: tr.created_at,
      ended_at: tr.ended_at,
      train: trained ? { eval: trained.eval, composite: trained.composite } : null,
      evaluations: [],
    };
    const evals = [], comps = [];
    for (const mdl of runModels) {
      const ev = tr.genome_hash && tr.suite_id
        ? db.evaluationFor({ genomeHash: tr.genome_hash, model: mdl, replicates, suiteId: tr.suite_id })
        : null;
      if (!ev) continue;
      entry.evaluations.push({ model: mdl, rollup: evalRollup(db, ev.id) });
      const sc = scoreEvaluation(db, cfg, ev.id, refByModel[mdl] ?? { cost: 1, steps: 1 }, formula);
      if (sc.eval != null) evals.push(sc.eval);
      if (sc.composite != null) comps.push(sc.composite);
    }
    entry.test = {
      eval: evals.length ? evals.reduce((a, b) => a + b, 0) / evals.length : null,
      composite: comps.length ? comps.reduce((a, b) => a + b, 0) / comps.length : null,
    };
    return entry;
  });
}

// Suite options for the "Run test" picker — ONLY this skill's own TEST-split suites, never the whole
// config catalogue (a clean-normalize run must not offer logic/lcb suites) and never train/val suites
// (the test runner refuses anything but split: test — the loop already owns those suites every round).
// Genome snapshots EXCLUDE eval/ (contamination boundary), so the suites are listed from the ORIGINAL
// seed dir recorded in the launch spec; a skill that ships no eval/ suites (e.g. the demo, whose suites
// live in demo/suites/) falls back to the holdout the run was launched with. Values are exactly what
// the test runner's resolveSuite accepts (a suite dir path or a config name); `id` is the suite's id
// (what test_runs.suite_id records), so the popup can count the points already measured per suite.
// `preferred` = the run's configured holdout when it's among the options, else the first option.
function testSuiteOptions(run) {
  let spec = {};
  try { spec = JSON.parse(run.launch_json ?? "{}"); } catch {}
  const out = [];
  const seen = new Set();
  const add = (value, label, id = null) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push({ value, label: label ?? value, id: id ?? value });
  };
  if (spec.skillDir) {
    try {
      for (const s of listSkillSuites(spec.skillDir)) {
        if (s.split !== "test") continue;
        add(s.dir, `${s.id} · test · ${s.tasks} task${s.tasks === 1 ? "" : "s"}`, s.id);
      }
    } catch {}
  }
  if (!out.length) add(spec.holdout, run.holdout ?? spec.holdout, run.holdout ?? spec.holdout);
  const preferred = spec.holdout && seen.has(spec.holdout) ? spec.holdout : (out[0]?.value ?? null);
  return { options: out, preferred };
}

// The no-skill baseline (design v3 §4 floor) for a run: per-model control scores (eval/cost/steps + a
// composite on the SAME footing as the round curve: seed-normalized via refByModel + the run's formula),
// read from the seed's train eval's `control` cells (the bare agent, no skill). Kept per model, plus a
// cross-model average composite/eval for the curve's flat dotted floor line. Each model also carries its
// eval rollup so the baseline drawer can render the control task×replicate matrix with cell drill-down.
// null when the run wasn't launched with --floor (no control cells anywhere).
function baselineOf(db, cfg, run, runModels, refByModel, formula) {
  if (!run.seed_hash || !run.suite) return null;
  const byModel = {};
  let any = false;
  for (const mdl of runModels) {
    const ev = db.evaluationFor({ genomeHash: run.seed_hash, model: mdl, replicates: run.replicates, suiteId: run.suite, evalFingerprint: suiteFpOf(run, run.suite) });
    if (!ev) continue;
    // Include the model from the moment its control cells EXIST (row-first: they're seeded 'pending'
    // when the seed eval opens), not only once one completes — so the dashboard's baseline card shows
    // a live progress bar through the seed eval instead of appearing out of nowhere already scored.
    // Scores stay null until a control cell completes (controlScores); composite() guards on null eval.
    const rollup = evalRollup(db, ev.id);
    if (!rollup?.cells?.some((c) => c.condition === "control")) continue;
    const raw = controlScores(db, cfg, ev.id) ?? { eval: null, cost: null, steps: null, n: 0 };
    byModel[mdl] = {
      ...raw,
      composite: composite(raw, refByModel[mdl] ?? { cost: 1, steps: 1 }, formula),
      rollup,
    };
    any = true;
  }
  if (!any) return null;
  const vals = (k) => Object.values(byModel).map((b) => b[k]).filter((v) => v != null && Number.isFinite(v));
  const avg = (k) => { const v = vals(k); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null; };
  return { byModel, eval: avg("eval"), composite: avg("composite") };
}

// Delete a run: drop the run row + its change history (attempts). Evaluations / cells / genomes are
// content-addressed and SHARED across runs (the eval cache + genome store), so they're intentionally
// left intact — other runs' lineage and cache stay valid. A running run is refused (its child is still
// writing); stop it first. Returns { ok } / { ok:false, error } for the SPA's inline delete.
function deleteRunAction(db, runId) {
  const run = db.runById(runId);
  if (!run) return { ok: false, error: "no such run" };
  if (run.status === "running") return { ok: false, error: "stop the run before deleting it" };
  try { db.deleteRun(runId); }
  catch (err) { return { ok: false, error: `delete failed: ${String(err?.message || err)}` }; }
  return { ok: true, deleted: runId };
}

// Drill-down for one cell: resolve its on-disk dir from the evaluation's artifacts_dir, read the live
// stream metrics + tail, the grader result.json, and any eval.log (files-are-truth — §6 popups).
async function cellDetail(db, evalId, condition, task, replicate) {
  const ev = db.evaluationById(evalId);
  if (!ev) return null;
  const row = db.cellRow(evalId, condition, task, replicate);
  if (row) row.model = ev.model; // cells don't store the model; attach it so the UI can price the cell
  const tests = db.testsFor(evalId, condition, task, replicate);
  const detail = { evalId, condition, task, replicate, model: ev.model, suite: ev.suite_id, split: ev.split, row, tests, stream: null, result: null, evalLog: null };
  // Only a cell that EXISTS in the DB resolves to disk, and its dir is built from the row's own
  // (suite-validated) task/condition — never from the raw URL segments, which could carry "..\\" /
  // separators and walk the fixed-name reads below out of the artifacts tree.
  if (ev.artifacts_dir && row) {
    const width = replicateWidth(ev.replicates);
    const dir = path.join(db.resolveArtifacts(ev.artifacts_dir), "cells", cellDirName({ model: ev.model, condition: row.condition, task: row.task, replicate: Number(row.replicate) }, width));
    const streamPath = path.join(dir, "stream.jsonl");
    if (fs.existsSync(streamPath)) {
      try {
        detail.stream = await parseStreamMetrics(streamPath);
      } catch {}
    }
    for (const [key, file] of [["result", "result.json"], ["evalLog", "eval.log"]]) {
      try {
        const t = fs.readFileSync(path.join(dir, file), "utf-8");
        detail[key] = t.length > 8000 ? t.slice(0, 4000) + `\n…[${t.length - 8000} chars truncated]…\n` + t.slice(-4000) : t;
      } catch {}
    }
  }
  return detail;
}

// ── skills (group runs by seed-skill name) ───────────────────────────────────

function listSkills(db) {
  const runs = enrichRuns(db, db.listRuns());
  const order = []; // preserve newest-first encounter order
  const byName = new Map();
  for (const r of runs) {
    const name = r.skill_name;
    if (!byName.has(name)) { byName.set(name, []); order.push(name); }
    byName.get(name).push(r);
  }
  return order.map((name) => {
    const rs = byName.get(name);
    const seed = rs[0].seed_hash;
    return {
      name,
      description: skillMetaOf(seed).description,
      runCount: rs.length,
      latestRunId: rs[0].id,
      latestAt: rs[0].created_at,
      runs: rs,
    };
  });
}

// ── history (per-cell rows for the iteration chart) ──────────────────────────

// An evaluation whose cells are usable for the charts: 'complete', OR 'partial' (settled with some failed
// cells — its COMPLETED cells are still valid data, surfaced with a ⚠ everywhere else in the UI). Excludes
// in-flight ('running'/'building') evals whose cells are still changing. This matches baselineOf /
// controlScores, which already read a partial train eval's completed control cells — so the History /
// Comparison pages don't disagree with the dashboard baseline card and the per-round views (before this,
// a run whose seed train eval settled 'partial' emitted NO train and NO control rows, so its no-skill
// baseline vanished from the Comparison page even though the baseline card still showed it).
const evalUsable = (ev) => !!ev && (ev.status === "complete" || ev.status === "partial");

// Every completed-evaluation cell for the runs of one skill, tagged with the (run, round, split, model)
// it belongs to, so the History chart can plot a metric over rounds (iteration) per run (regime), with
// train (the run's suite) vs holdout (the run's holdout) as the two conditions AND one series per eval
// MODEL (multi-model runs evaluate every model). A genome reused across rounds/runs/models yields one
// row-set per (run, round, split, model) it appears in. `models` is the model universe (chart legend).
function historyFor(db, skill, cfg) {
  const runs = enrichRuns(db, db.listRuns()).filter((r) => r.skill_name === skill);
  const rows = [];
  // The no-skill floor (design v3 §4): control cells live in the seed's train eval per model — genome-
  // independent, so one flat reference per (run, model). Collected SEPARATELY from `rows` (the skill
  // trajectory) and kept per model (no averaging) for the chart to draw a floor line / Δ-vs-floor view.
  const control = [];
  const modelSet = new Set();
  for (const run of runs) {
    const runModels = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
    // Per-cell composite under the run's OWN value function (formula + the seed's per-model refs), so
    // the charts can plot the score the loop actually optimizes. Train, TEST, and control cells
    // normalize to the seed's TRAIN cost/steps (test matches testRunsOf — "exactly like the train
    // curve"); validation cells use the val suite's own seed refs (the loop normalizes each suite to
    // its own seed). Null when the cell has no graded tests.
    const formula = formulaOf(run, cfg);
    const trainRef = seedTrainRef(db, cfg, run, runModels);
    const valRef = run.val ? seedSuiteRef(db, cfg, run, runModels, run.val) : {};
    const cellComposite = (c, ref) => {
      const ev = cellMeanScore(c);
      if (ev == null) return null;
      return evalFormula(formula, { eval: ev, cost: cellCost(c, cfg), steps: c.steps }, ref ?? { cost: 1, steps: 1 });
    };
    const slimCell = (c) => ({
      task: c.task, replicate: c.replicate,
      score_sum: c.score_sum, total: c.total, steps: c.steps,
      input_tokens: c.input_tokens, cache_creation_tokens: c.cache_creation_tokens,
      cache_read_tokens: c.cache_read_tokens, output_tokens: c.output_tokens,
    });
    for (const a of db.attemptsFor(run.id)) {
      if (!a.candidate_hash || !run.suite) continue;
      for (const model of runModels) {
        // VALIDATION rows (the gate suite, auto-run each round) — same cell shape, split/condition
        // "val". Collected before the train eval's completeness check so a round whose train eval is
        // missing/partial still contributes its (complete) validation points.
        if (run.val) {
          const vev = db.evaluationFor({ genomeHash: a.candidate_hash, model, replicates: run.replicates, suiteId: run.val, evalFingerprint: suiteFpOf(run, run.val) });
          if (evalUsable(vev)) {
            modelSet.add(model);
            for (const c of db.cellsFor(vev.id)) {
              if (c.condition !== "skill") continue;
              rows.push({
                run_id: run.id,
                round: a.round,
                genome_hash: a.candidate_hash,
                eval_id: vev.id,
                split: "val",
                suite_id: run.val,
                created_at: vev.created_at,
                model: vev.model,
                condition: "val",
                composite: cellComposite(c, valRef[model]),
                ...slimCell(c),
              });
            }
          }
        }
        const ev = db.evaluationFor({ genomeHash: a.candidate_hash, model, replicates: run.replicates, suiteId: run.suite, evalFingerprint: suiteFpOf(run, run.suite) });
        if (!evalUsable(ev)) continue;
        modelSet.add(model);
        for (const c of db.cellsFor(ev.id)) {
          if (c.condition === "control") {
            if (c.status === "complete") control.push({ run_id: run.id, model: ev.model, composite: cellComposite(c, trainRef[model]), ...slimCell(c) });
            continue;
          }
          if (c.condition !== "skill") continue;
          rows.push({
            run_id: run.id,
            round: a.round,
            genome_hash: a.candidate_hash,
            eval_id: ev.id,
            split: "train",
            suite_id: run.suite,
            created_at: ev.created_at,
            model: ev.model,
            condition: "train", // chart "type" reuses skill-eval's skill/control machinery as train/test
            composite: cellComposite(c, trainRef[model]),
            ...slimCell(c),
          });
        }
      }
    }
    // Test points come from the ON-DEMAND test timeline (db.test_runs), not from the attempts: the loop
    // never evaluates the test suite, so a round has test cells only where a "Run test" measured its
    // genome. Plotted at the tested champion's round; two test runs of the same champion+suite share
    // one evaluation (cache), deduped here so the chart doesn't double-weight the point.
    const seenTest = new Set();
    for (const tr of db.testRunsFor(run.id)) {
      if (!tr.genome_hash || !tr.suite_id || tr.round == null) continue;
      for (const model of runModels) {
        const ev = db.evaluationFor({ genomeHash: tr.genome_hash, model, replicates: tr.replicates ?? run.replicates, suiteId: tr.suite_id });
        if (!ev || ev.status !== "complete") continue;
        const key = `${ev.id}|${tr.round}`;
        if (seenTest.has(key)) continue;
        seenTest.add(key);
        modelSet.add(model);
        for (const c of db.cellsFor(ev.id)) {
          if (c.condition !== "skill") continue;
          rows.push({
            run_id: run.id,
            round: tr.round,
            genome_hash: tr.genome_hash,
            eval_id: ev.id,
            split: "test",
            suite_id: tr.suite_id,
            created_at: ev.created_at,
            model: ev.model,
            condition: "test",
            composite: cellComposite(c, trainRef[model]),
            ...slimCell(c),
          });
        }
      }
    }
  }
  return {
    skill,
    models: [...modelSet],
    runs: runs.map((r) => ({ id: r.id, suite: r.suite, val: r.val, holdout: r.holdout, model: r.model, models: r.models, replicates: r.replicates, created_at: r.created_at, rounds_total: r.rounds_total })),
    rows,
    control,
  };
}

// ── genome file tree + diff (the mutation made, for Round Analysis) ─────────────

function isTextPath(p) {
  return TEXT_EXT.has(path.extname(p).toLowerCase()) || path.basename(p) === "SKILL.md";
}

function walkGenome(root) {
  const out = [];
  const rec = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(abs, r);
      else {
        let size = 0;
        try { size = fs.statSync(abs).size; } catch {}
        out.push({ path: r, size, isText: isTextPath(r) });
      }
    }
  };
  rec(root, "");
  return out;
}

function genomeFiles(hash) {
  if (!isSafeSegment(hash)) return null;
  const dir = path.join(genomesDir(), hash);
  if (!fs.existsSync(dir)) return null;
  return { hash, skill: skillMetaOf(hash), files: walkGenome(dir) };
}

function readGenomeFile(hash, rel) {
  if (!isSafeSegment(hash)) return null;
  const dir = path.resolve(path.join(genomesDir(), hash));
  const full = path.resolve(path.join(dir, rel));
  if (full === dir || !isInside(dir, full)) return null;
  try {
    const buf = fs.readFileSync(full);
    if (buf.includes(0)) return { path: rel, binary: true, text: null };
    const t = buf.toString("utf-8");
    return { path: rel, binary: false, text: t.length > 40000 ? t.slice(0, 40000) + "\n…[truncated]…" : t };
  } catch {
    return null;
  }
}

// A simple LCS line diff (no deps). Genomes are tiny; cap inputs so the O(n·m) table stays bounded.
function diffLines(a, b) {
  const CAP = 2000;
  if (a.length > CAP || b.length > CAP) {
    return [{ t: "~", s: `(file too large to diff: ${a.length} → ${b.length} lines)` }];
  }
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: " ", s: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "-", s: a[i] }); i++; }
    else { ops.push({ t: "+", s: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: "-", s: a[i++] });
  while (j < m) ops.push({ t: "+", s: b[j++] });
  return ops;
}

// The diff between a genome and its parent (genomes.parent_hash): per-file status + line ops for text
// files. This IS "the mutation made" — what the agent changed between the incumbent and the candidate.
function diffVsParent(db, hash) {
  const g = db.db.prepare(`SELECT hash, parent_hash FROM genomes WHERE hash = ?`).get(hash);
  if (!g) return null;
  const childDir = path.join(genomesDir(), hash);
  const parent = g.parent_hash;
  const parentDir = parent ? path.join(genomesDir(), parent) : null;
  const childFiles = fs.existsSync(childDir) ? walkGenome(childDir) : [];
  const parentFiles = parentDir && fs.existsSync(parentDir) ? walkGenome(parentDir) : [];
  const cmap = new Map(childFiles.map((f) => [f.path, f]));
  const pmap = new Map(parentFiles.map((f) => [f.path, f]));
  const allPaths = [...new Set([...cmap.keys(), ...pmap.keys()])].sort();
  const readText = (root, rel) => {
    try {
      const buf = fs.readFileSync(path.join(root, rel));
      if (buf.includes(0)) return null;
      return buf.toString("utf-8");
    } catch { return null; }
  };
  const changes = [];
  for (const p of allPaths) {
    const inC = cmap.has(p), inP = pmap.has(p);
    let status = inC && inP ? "modified" : inC ? "added" : "removed";
    let ops = null, identical = false;
    if (isTextPath(p)) {
      const ct = inC ? readText(childDir, p) : "";
      const pt = inP ? readText(parentDir, p) : "";
      if (ct != null && pt != null) {
        if (ct === pt) { identical = true; }
        else ops = diffLines(pt.split("\n"), ct.split("\n"));
      }
    }
    if (status === "modified" && identical) continue; // unchanged file — skip
    changes.push({ path: p, status, isText: isTextPath(p), ops });
  }
  return { hash, parent, changes };
}

// ── round view (everything the Round Analysis page needs for one round) ─────────
// One round of a run, resolved for a chosen split (train = the run's suite, test = the suite an
// on-demand test run measured this genome on): the attempt row, the candidate + seed (baseline)
// evaluation rollups for that split, the aggregated per-test means, and the diff that IS the
// mutation. One fetch drives the whole page.
function aggregateTests(db, evalId) {
  const rows = db.db
    .prepare(`SELECT name, score FROM tests WHERE eval_id = ? AND condition = 'skill'`)
    .all(evalId);
  const acc = new Map();
  for (const r of rows) {
    const k = r.name;
    if (!acc.has(k)) acc.set(k, { name: r.name, sum: 0, n: 0 });
    const a = acc.get(k); a.sum += r.score; a.n += 1;
  }
  return [...acc.values()].map((a) => ({ name: a.name, mean: a.n ? a.sum / a.n : null, n: a.n }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

function roundView(db, runId, roundArg, splitParam, seqParam = null, cfg = null) {
  const run = db.runById(runId);
  if (!run) return null;
  const attempts = db.attemptsFor(runId);
  // A round can hold several sibling attempts (branching/population). Resolve the requested sequence, else
  // the round's REPRESENTATIVE (kept, else best-composite) — the SAME pick the timeline card uses, so the
  // card and this detail page can never disagree again (the bug that motivated this). `siblings` lets the
  // page offer a c0/c1 switcher.
  const roundSibs = attempts.filter((a) => a.round === Number(roundArg));
  if (!roundSibs.length) return null;
  const seq = seqParam == null || seqParam === "" ? null : Number(seqParam);
  const attempt = (seq != null && roundSibs.find((a) => (a.sequence ?? 0) === seq)) || representative(roundSibs);
  if (!attempt) return null;
  const seed = attempts.find((a) => a.round === 0) || null;
  // test = the suite this round's genome was last TESTED on (the on-demand test timeline), falling back
  // to the run's configured holdout for stores predating test runs. The loop itself never evaluates a
  // test suite, so the toggle only appears where a "Run test" actually measured this genome.
  const testedSuites = db.testRunsFor(runId)
    .filter((t) => t.genome_hash === attempt.candidate_hash && t.suite_id)
    .map((t) => t.suite_id);
  const splitMap = { train: run.suite, test: testedSuites[testedSuites.length - 1] ?? run.holdout };

  // The run's own eval models (multi-model runs evaluate every one each round, weighted equally).
  const runModels = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  const modelInList = runModels.map(() => "?").join(",");

  // Same cross-run leak guard as the model/replicates filters below, extended to the cache contract:
  // where the run recorded a fingerprint for a suite (suite_fingerprints), identity queries match only
  // rows of that contract — a leftover eval the loop would NOT reuse must not render as this run's data.
  // Suites with no record (legacy runs, test suites) contribute an empty clause (unfiltered, as before).
  const fpSql = (suiteId) => (suiteFpOf(run, suiteId) === undefined ? "" : " AND eval_fingerprint = ?");
  const fpParams = (suiteId) => { const fp = suiteFpOf(run, suiteId); return fp === undefined ? [] : [fp]; };

  // Replicate counts that legitimately belong to this run per split: the run's own count on train, plus
  // any per-test override a "Run test" used on this genome (test runs may pick their own replicates).
  const repsFor = (sp) => {
    const reps = new Set([Number(run.replicates)]);
    if (sp === "test") {
      for (const t of db.testRunsFor(runId)) {
        if (t.genome_hash === attempt.candidate_hash && t.suite_id === splitMap.test) reps.add(Number(t.replicates ?? run.replicates));
      }
    }
    return reps;
  };

  // Did THIS run ATTEMPT the genome on this suite? Match the run's OWN models + legitimate replicate
  // counts, not just "any eval exists" — otherwise a stray cross-run eval (same content-addressed genome,
  // different config) makes a split toggle appear that belongs to another run. ANY eval row of this
  // identity counts, whatever its status: settled data must never disappear because the eval is busy
  // again (a resume re-runs a partial eval's failed cells with the row flipped back to 'running' —
  // the 119 already-scored cells still deserve to render), and an in-flight/crashed eval shows the
  // cells it has (the client renders per-cell state: scores, "…", ✗, and the partial warning).
  const anyEval = (hash, suiteId, reps) => hash && suiteId && runModels.length && reps.size
    ? db.db.prepare(`SELECT 1 FROM evaluations WHERE genome_hash = ? AND suite_id IS ? AND model IN (${modelInList}) AND replicates IN (${[...reps].map(() => "?").join(",")})${fpSql(suiteId)} LIMIT 1`).get(hash, suiteId, ...runModels, ...reps, ...fpParams(suiteId))
    : null;
  // The primary split is the TRAIN (optimization) suite; validation and test are surfaced ALONGSIDE it
  // (valByModel / testByModel below), not as a toggle — so all three suites read consistently. (Test used
  // to be a togglable primary split; it's now an always-alongside peer of validation.)
  const splits = [];
  for (const sp of ["train"]) if (anyEval(attempt.candidate_hash, splitMap[sp], repsFor(sp))) splits.push(sp);
  const split = splits.includes(splitParam) ? splitParam : (splits[0] || "train");
  const suiteId = splitMap[split];
  const allowedReps = repsFor(split);

  // Every (model, replicates) that produced a COMPLETE eval ROW of the candidate genome on this split —
  // so the page renders one column group per model (sorted alphabetically — all models are equal, none is
  // primary). Includes models whose cells all failed, so a failed model shows as an empty/"failed" column
  // instead of vanishing. RESTRICTED to THIS run's identity: a genome is content-addressed, so a different
  // run that scored the same genome (commonly the shared seed) under a different model set or replicate count
  // left its own eval rows behind. Without this filter those leak in as phantom groups — e.g. a second
  // 'haiku' group at the OTHER run's replicate count. Keep only the run's own models at its replicate count.
  const modelRows = (attempt.candidate_hash && suiteId
    ? db.db.prepare(`SELECT DISTINCT model, replicates FROM evaluations WHERE genome_hash = ? AND suite_id IS ?${fpSql(suiteId)}`).all(attempt.candidate_hash, suiteId, ...fpParams(suiteId))
    : []
  ).filter((r) => allowedReps.has(Number(r.replicates)) && runModels.includes(r.model));
  modelRows.sort((a, b) => a.model.localeCompare(b.model));

  const rollupBy = (hash, model, replicates, suite = suiteId) => {
    if (!hash) return null;
    // Latest eval of this identity, whatever its status — settled scores keep rendering while the
    // eval is re-opened for a heal, an all-failed one is labeled "eval failed", and an in-flight one
    // shows its cells filling in (the client renders per-cell state).
    const ev = db.db
      .prepare(`SELECT id FROM evaluations WHERE genome_hash = ? AND suite_id IS ? AND model = ? AND replicates = ?${fpSql(suite)} ORDER BY created_at DESC LIMIT 1`)
      .get(hash, suite, model, replicates, ...fpParams(suite));
    return ev ? evalRollup(db, ev.id) : null;
  };
  const byModel = modelRows.map(({ model, replicates }) => {
    const candEval = rollupBy(attempt.candidate_hash, model, replicates);
    const baselineEval = seed ? rollupBy(seed.candidate_hash, model, replicates) : null;
    return {
      model, replicates,
      eval: candEval, baselineEval,
      tests: candEval ? aggregateTests(db, candEval.evalId) : [],
      baselineTests: baselineEval ? aggregateTests(db, baselineEval.evalId) : [],
    };
  });

  // The VALIDATION column set (runs launched with --val): the same per-model shape as byModel, on the
  // validation suite, ALWAYS included (independent of the picked split) so the page renders validation
  // alongside the split's own data. The loop auto-runs validation at the run's own replicate count, so
  // only that count (and the run's own models) qualifies — same cross-run leak guard as modelRows.
  const valSuiteId = run.val ?? null;
  const valModelRows = (attempt.candidate_hash && valSuiteId
    ? db.db.prepare(`SELECT DISTINCT model, replicates FROM evaluations WHERE genome_hash = ? AND suite_id IS ?${fpSql(valSuiteId)}`).all(attempt.candidate_hash, valSuiteId, ...fpParams(valSuiteId))
    : []
  ).filter((r) => Number(r.replicates) === Number(run.replicates) && runModels.includes(r.model));
  valModelRows.sort((a, b) => a.model.localeCompare(b.model));
  const valByModel = valModelRows.map(({ model, replicates }) => {
    const candEval = rollupBy(attempt.candidate_hash, model, replicates, valSuiteId);
    const baselineEval = seed ? rollupBy(seed.candidate_hash, model, replicates, valSuiteId) : null;
    return {
      model, replicates,
      eval: candEval, baselineEval,
      tests: candEval ? aggregateTests(db, candEval.evalId) : [],
      baselineTests: baselineEval ? aggregateTests(db, baselineEval.evalId) : [],
    };
  });
  // The TEST column set (the on-demand test timeline): the same per-model shape as byModel/valByModel, on
  // the suite this genome was last TESTED on, ALWAYS surfaced alongside train + validation (never a
  // toggle). Empty when this genome was never tested — the loop never evaluates a test suite, so test
  // rollups exist only where a "Run test" measured this exact genome. Test may use a per-test replicate
  // override, so match the last test's replicate count (not the run's own).
  const testRunRows = db.testRunsFor(runId).filter((t) => t.genome_hash === attempt.candidate_hash && t.suite_id === splitMap.test);
  const testSuiteId = testRunRows.length ? splitMap.test : null;
  const testReps = Number(testRunRows[testRunRows.length - 1]?.replicates ?? run.replicates);
  const testModelRows = (attempt.candidate_hash && testSuiteId
    ? db.db.prepare(`SELECT DISTINCT model, replicates FROM evaluations WHERE genome_hash = ? AND suite_id IS ?`).all(attempt.candidate_hash, testSuiteId)
    : []
  ).filter((r) => Number(r.replicates) === testReps && runModels.includes(r.model));
  testModelRows.sort((a, b) => a.model.localeCompare(b.model));
  const testByModel = testModelRows.map(({ model, replicates }) => {
    const candEval = rollupBy(attempt.candidate_hash, model, replicates, testSuiteId);
    const baselineEval = seed ? rollupBy(seed.candidate_hash, model, replicates, testSuiteId) : null;
    return {
      model, replicates,
      eval: candEval, baselineEval,
      tests: candEval ? aggregateTests(db, candEval.evalId) : [],
      baselineTests: baselineEval ? aggregateTests(db, baselineEval.evalId) : [],
    };
  });
  // The test score block for the Score & verdict grid: averaged eval/cost/steps/composite over the run's
  // models, each normalized to the seed's means on the TEST suite (its own ref, exactly like train/val
  // normalize to their own seed means), with Δ vs the SEED genome. Test never gates — it has no incumbent
  // — so the seed is the only meaningful reference (matching the eval-field table's "Δ vs seed"). Null
  // when this genome was never tested. Needs cfg + the run's formula; both are available here.
  let testScore = null;
  if (testSuiteId && cfg) {
    const formula = formulaOf(run, cfg);
    const testRef = seedSuiteRef(db, cfg, run, runModels, testSuiteId);
    const scoresOn = (hash) => {
      if (!hash) return null;
      const acc = { eval: [], cost: [], steps: [], composite: [] };
      for (const mdl of runModels) {
        const ev = db.evaluationFor({ genomeHash: hash, model: mdl, replicates: testReps, suiteId: testSuiteId });
        if (!ev || ev.status !== "complete") continue; // partial evals would show noisy in-flight means
        const sc = scoreEvaluation(db, cfg, ev.id, testRef[mdl] ?? { cost: 1, steps: 1 }, formula);
        for (const k of Object.keys(acc)) if (sc[k] != null) acc[k].push(sc[k]);
      }
      const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : null);
      return acc.eval.length ? { eval: avg(acc.eval), cost: avg(acc.cost), steps: avg(acc.steps), composite: avg(acc.composite) } : null;
    };
    const cand = scoresOn(attempt.candidate_hash);
    const seedSc = seed ? scoresOn(seed.candidate_hash) : null;
    if (cand) {
      const d = (k) => (cand[k] != null && seedSc?.[k] != null ? cand[k] - seedSc[k] : null);
      testScore = { suiteId: testSuiteId, eval: cand.eval, cost: cand.cost, steps: cand.steps, composite: cand.composite, d_eval: d("eval"), d_cost: d("cost"), d_steps: d("steps"), d_composite: d("composite") };
    }
  }

  const diff = attempt.candidate_hash ? diffVsParent(db, attempt.candidate_hash) : null;

  // ONE picker entry per round (its representative), not one per sibling — a 2-child round used to show
  // two identical "round N" rows. siblingCount lets the picker annotate multi-candidate rounds.
  const roundList = [];
  const seenRounds = new Set();
  for (const a of attempts) {
    if (seenRounds.has(a.round)) continue;
    seenRounds.add(a.round);
    const sibs = attempts.filter((x) => x.round === a.round);
    const rep = representative(sibs);
    roundList.push({ round: a.round, candidate_hash: rep.candidate_hash, accepted: rep.accepted == null ? null : !!rep.accepted, summary: rep.summary, note: rep.note, siblingCount: sibs.length });
  }

  return {
    run: { ...run, skill_name: skillNameOfRun(run), champion: championOf(attempts) },
    attempt: { ...attempt, accepted: attempt.accepted == null ? null : !!attempt.accepted },
    seed,
    rounds: roundList,
    // Every sibling of the CURRENT round, so the detail page can render a c0/c1 switcher.
    siblings: roundSibs.map((a) => ({ round: a.round, sequence: a.sequence ?? 0, candidate_hash: a.candidate_hash, accepted: a.accepted == null ? null : !!a.accepted, note: a.note, strategy_role: a.strategy_role })),
    split, splits, suiteId, suiteBySplit: splitMap, byModel, valSuiteId, valByModel,
    testSuiteId, testByModel, testScore, diff,
  };
}

// ── run launcher (Home page "run mutations manually") ─────────────────────────
// Spawn run.mjs as a child of this server. The loop writes mutator.db; the dashboard polls it (WAL).
// DRY by default (zero spend, the fakes); `real:true` opts into token spend. One at a time — the loop
// is the single DB writer (design §5), so we refuse to start a second while one is running.
//
// Two launch shapes from the UI:
//   • "New run"  (fresh:true)         — a brand-new run id even with identical settings (a unique nonce
//                                        is folded into the run identity), kept separately.
//   • "Add rounds" (additive:true)    — replay an existing run's EXACT launch spec (runs.launch_json)
//                                        with a higher --rounds, so loop.js resumes the SAME run id and
//                                        runs N more mutation rounds.

const launches = []; // { id, pid, cmd, args, real, kind, runId, startedAt, status, code, tail:[] }
let _launchSeq = 0;

function runningLaunch() {
  return launches.find((l) => l.status === "running");
}

function enrichRuns(db, runs) {
  const byRun = new Map();
  for (const a of db.allAttempts()) {
    const rows = byRun.get(a.run_id) ?? [];
    rows.push(a);
    byRun.set(a.run_id, rows);
  }
  return runs.map((r) => enrichRun(db, r, byRun.get(r.id) ?? []));
}

function activeWorker() {
  try { return CURRENT.db.activeLease(WORK_LEASE_NAME, WORK_LEASE_TTL_MS); }
  catch { return null; }
}

// A live worker in a NON-served store: one-run-at-a-time is global across stores, and the served
// store's own lease is already activeWorker's job. Checks the same work lease the loop takes, so a
// stale 'running' row in a parked store never blocks a launch. Best-effort per store — an unreadable
// db just doesn't block.
function otherStoreWorker() {
  for (const s of discoverStores()) {
    if (s.active) continue;
    try {
      const d = openDb(s.path);
      const lease = d.activeLease(WORK_LEASE_NAME, WORK_LEASE_TTL_MS);
      d.close();
      if (lease) return { label: s.label };
    } catch { /* unreadable store — don't block launching on it */ }
  }
  return null;
}

function pushTail(l, chunk) {
  for (const line of String(chunk).split(/\r?\n/)) {
    if (line === "") continue;
    l.tail.push(line);
    const runId = /^run-id=([a-f0-9]{16})$/i.exec(line)?.[1];
    if (runId) l.runId = runId;
  }
  if (l.tail.length > 400) l.tail.splice(0, l.tail.length - 400);
}

// A fresh-run nonce: a short unique token folded into the run identity so an otherwise-identical
// experiment gets its OWN run row. (Date/random are fine here — server.js is not a workflow script.)
function freshNonce() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
}

// Resolve the replay spec for "Add rounds": the exact options the run was launched with (runs.launch_json)
// so re-spawning run.mjs lands on the SAME run id and resumes. For the seed we prefer the genome store
// (immutable, content-addressed) so the replayed seed hash — hence the run id — reproduces even if the
// original skill directory moved or changed on disk. Returns { ok, spec, maxRound } or { ok:false, error }.
function additiveSpec(db, runId) {
  const run = db.runById(runId);
  if (!run) return { ok: false, error: "no such run" };
  if (!run.launch_json) return { ok: false, error: "this run predates “Add rounds” — start it again with “New run” to enable adding rounds" };
  let spec;
  try { spec = JSON.parse(run.launch_json); } catch { return { ok: false, error: "this run's launch spec is unreadable — start a new run" }; }
  if (typeof spec.real !== "boolean") {
    return { ok: false, error: "this run predates exact dry/real replay — start a new run instead of risking a mode change" };
  }
  const seedDir = run.seed_hash ? path.join(genomesDir(), run.seed_hash) : null;
  if (seedDir && fs.existsSync(seedDir)) spec.skillDir = seedDir;
  const maxRound = db.attemptsFor(runId).reduce((m, a) => Math.max(m, a.round), 0);
  return { ok: true, spec, maxRound };
}

export function additiveReplayOptions(spec, rounds) {
  return { ...spec, real: spec?.real === true, rounds };
}

// Strip OUR fakes from the child's env so a server started in dry mode (`run.mjs --serve` sets the fake
// bins) never poisons a --real child into mutating with the fake. (run.mjs also force-selects the real
// agent under --real; this is belt-and-suspenders so the child's env is unambiguous.)
function cleanChildEnv() {
  const e = { ...process.env };
  const fakesDir = path.resolve(path.join(PROJECT_ROOT, "fakes"));
  // Case-insensitive on Windows (drive-letter / folder case can differ between the inherited env and
  // PROJECT_ROOT while naming the same fake) — matches run.mjs's own guard.
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const isFake = (p) => { try { return !!p && fold(path.resolve(p)).startsWith(fold(fakesDir + path.sep)); } catch { return false; } };
  if (isFake(e.SKILL_EVAL_CLAUDE_BIN)) delete e.SKILL_EVAL_CLAUDE_BIN;
  if (isFake(e.SKILL_EVAL_MUTATOR_BIN)) delete e.SKILL_EVAL_MUTATOR_BIN;
  return e;
}

function validateSuiteArg(cfg, value, expectedSplit) {
  const entry = cfg?.suites?.[value];
  const configured = typeof entry === "string" ? entry : entry?.dir;
  const rawDir = configured || String(value);
  const dir = path.isAbsolute(rawDir) ? rawDir : path.resolve(PROJECT_ROOT, rawDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: false, error: `unknown suite "${value}"` };
  try {
    const suite = validateLoadedSuite(loadSuite(dir), dir);
    if (suite.split !== expectedSplit) return { ok: false, error: `suite "${value}" must declare split: ${expectedSplit} (got ${JSON.stringify(suite.split)})` };
    return { ok: true };
  } catch (e) { return { ok: false, error: `suite "${value}": ${e.message}` }; }
}

// The launch fields childArgs passes through VERBATIM as argv values. Each must be a plain string (or
// number) that cannot be mistaken for a flag: run.mjs parses with argv.includes("--real") /
// indexOf(name), so a value such as "--real" (e.g. as a model or mutator-model name) would silently
// flip a dry launch into a real-spend one, and a non-string (an object/array) crashes path handling.
// Returns the offending field name, or null.
export function unsafeLaunchField(opts) {
  const bad = (v) => v != null && v !== "" && ((typeof v !== "string" && typeof v !== "number") || String(v).trim().startsWith("-"));
  for (const k of ["suite", "val", "holdout", "mutatorModel", "sandbox", "strategy", "nonce", "resumeRunId", "testRun", "skillDir", "model"]) {
    if (bad(opts?.[k])) return k;
  }
  if (opts?.models != null) {
    if (!Array.isArray(opts.models)) return "models";
    if (opts.models.some(bad)) return "models";
  }
  return null;
}

// The child's exact argv for a launch spec — shared by the real spawn (startLaunch) and the
// resume-identity probe below, which must reproduce the spawn argv-for-argv or its verdict is
// about a different launch.
function childArgs(opts, skillDir) {
  // Eval models (skill-eval style): a subset of the configured models. EVERY selected model is evaluated
  // each round and the KEEP/REJECT gate is the AVERAGE composite across them — all models are weighted
  // equally and the set is order-independent (no primary). loop.js takes them as --models a,b,c.
  const models = Array.isArray(opts.models)
    ? opts.models.map((m) => String(m).trim()).filter(Boolean)
    : (opts.model ? [String(opts.model).trim()] : []);
  const metaEvery = opts.metaSkillEvery ?? opts.distillEvery; // distillEvery = legacy launch_json key
  const args = ["run.mjs"];
  if (opts.real) args.push("--real");
  if (opts.testRun) args.push("--test-run", String(opts.testRun)); // test mode: run.mjs runs test-run.js, not the loop
  if (opts.testRun && opts.tests != null) args.push("--tests", String(opts.tests)); // cap on NEW lineage points this session
  if (skillDir) args.push("--skill-dir", skillDir);
  if (opts.suite) args.push("--suite", opts.suite);
  if (opts.val) args.push("--val", opts.val);
  if (opts.holdout) args.push("--holdout", opts.holdout);
  if (models.length) args.push("--models", models.join(","));
  if (opts.mutatorModel) args.push("--mutator-model", opts.mutatorModel);
  if (opts.replicates) args.push("--replicates", String(opts.replicates));
  if (opts.rounds != null) args.push("--rounds", String(opts.rounds));
  if (opts.wCost != null) args.push("--w-cost", String(opts.wCost));
  if (opts.wSteps != null) args.push("--w-steps", String(opts.wSteps));
  if (opts.minImprovement != null) args.push("--min-improvement", String(opts.minImprovement));
  if (opts.gateZ != null) args.push("--gate-z", String(opts.gateZ)); // noise-calibrated KEEP gate (pipeline §2)
  if (metaEvery != null) args.push("--meta-skill-every", String(metaEvery)); // meta-skill cadence (pipeline §3)
  // v4 strategy + formula. `--formula-json` carries the tree inline (the drawer POSTs structured
  // JSON; no file needed). strategyOpts is JSON-serialized; a greedy strategy with no opts is
  // valid — the fold-only-when-non-default guard in deriveRunId keeps its id byte-stable.
  if (opts.strategy) args.push("--strategy", String(opts.strategy));
  if (opts.strategyOpts && Object.keys(opts.strategyOpts).length) args.push("--strategy-opts", JSON.stringify(opts.strategyOpts));
  if (opts.formula) args.push("--formula-json", JSON.stringify(opts.formula));
  if (opts.maxTurns != null) args.push("--max-turns", String(opts.maxTurns));
  if (opts.concurrency != null) args.push("--concurrency", String(opts.concurrency));
  if (opts.buildTimeoutMs != null) args.push("--build-timeout-ms", String(opts.buildTimeoutMs));
  if (opts.buildHeartbeatMs != null) args.push("--build-heartbeat-ms", String(opts.buildHeartbeatMs));
  if (opts.mutateTimeoutMs != null) args.push("--mutate-timeout-ms", String(opts.mutateTimeoutMs));
  if (opts.mutateHeartbeatMs != null) args.push("--mutate-heartbeat-ms", String(opts.mutateHeartbeatMs));
  if (opts.criticRetries != null) args.push("--critic-retries", String(opts.criticRetries));
  if (opts.sandbox) args.push("--sandbox", String(opts.sandbox));
  if (opts.nonce) args.push("--run-nonce", String(opts.nonce));
  if (opts.resumeRunId) args.push("--resume-run-id", String(opts.resumeRunId));
  if (opts.floor) args.push("--floor"); // no-skill floor (report-only); replayed via launch_json on "Add rounds"
  // Scratch mode: seed = deterministic empty stub; forces the floor off in loop.js (the empty seed's
  // round 0 IS the baseline). Replay-safe: the stub re-derives byte-identically even from the genome
  // dir additiveSpec swaps in, so "Add rounds" lands on the same seed hash → the same run id.
  if (opts.scratch) args.push("--scratch");
  // Solve phase (scripts/solve.js). launch_json stores the RESOLVED boolean, so "Add rounds" replays
  // deterministically; an absent opts.solve leaves the loop's auto default (on for --real) in force.
  if (opts.solve === true) args.push("--solve");
  else if (opts.solve === false) args.push("--no-solve");
  if (opts.solveAttempts != null) args.push("--solve-attempts", String(opts.solveAttempts));
  if (opts.solveMinScore != null) args.push("--solve-min-score", String(opts.solveMinScore));
  if (opts.keep) args.push("--keep");
  args.push("--no-serve"); // this dashboard is already serving — the child must not start a duplicate
  // Pin the child to the SERVED store: --data-dir beats the env run.mjs would otherwise inherit (the
  // data-dir THIS server was started with), so a launch always writes to the store being viewed — and
  // _storePath stays truthful. Not part of the run identity, so additive replays and resumes
  // still land on the same run id.
  args.push("--data-dir", path.dirname(CURRENT.path || DB_PATH));
  return args;
}

// ── resume identity (the v5 execution contract, checked ahead of the click) ─────────────────────
// "Add rounds"/▶ resume replay a run's launch spec; the child re-derives the run id from CURRENT
// bytes (loop.js deriveRunId — protocol scripts, agents, suite files, config all fold in) and dies
// with "resume contract changed" on a mismatch. This probe runs that exact derivation ahead of
// time — the same argv plus --probe-identity, exiting right after deriveRunId, zero spend, no work
// lease — so the round bar can DISABLE +/▶ and say why, instead of the user discovering the fork
// as a failed launch. Verdicts are cached per run id with a TTL (any byte edit on disk can flip
// the verdict without this server noticing, so they must expire); an inconclusive probe (child
// died before deriving, e.g. a bad suite) never blocks — the click then surfaces the real error.
const identityProbes = new Map(); // runId → { at, state:'ok'|'fork', derivedRunId, reason, inflight? }
const IDENTITY_PROBE_TTL_MS = 30_000;

function forkReason(runId, derived) {
  return `script/agent/suite/config bytes changed since this run launched — a resume now derives run ${derived}, not ${runId} (the loop would refuse with "resume contract changed"). Start a New run to continue the experiment.`;
}

function probeResumeIdentity(runId) {
  const prev = identityProbes.get(runId);
  if (prev?.inflight) return prev.inflight;
  if (prev && Date.now() - prev.at < IDENTITY_PROBE_TTL_MS) return Promise.resolve(prev);
  const r = additiveSpec(CURRENT.db, runId);
  if (!r.ok) return Promise.resolve(null); // not replayable — the legacy-run path already explains itself
  const opts = { ...additiveReplayOptions(r.spec, 0), resumeRunId: runId }; // rounds is not part of the identity
  const args = [...childArgs(opts, opts.skillDir), "--probe-identity"];
  const inflight = new Promise((resolve) => {
    const settle = (verdict) => {
      // Keep the last decided verdict on an inconclusive probe (but stamp it, so retries are
      // TTL-throttled rather than fired every poll).
      const kept = verdict ?? (prev?.state ? { ...prev, at: Date.now() } : null);
      if (kept) identityProbes.set(runId, kept);
      else identityProbes.delete(runId);
      resolve(kept);
    };
    let child;
    try {
      child = spawn(process.execPath, args, { cwd: PROJECT_ROOT, env: cleanChildEnv() });
    } catch { return settle(null); }
    let out = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 60_000);
    child.stdout?.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); settle(null); });
    child.on("exit", () => {
      clearTimeout(timer);
      let derived = null;
      for (const line of out.split(/\r?\n/)) {
        try { derived = JSON.parse(line)?.probeIdentity?.derivedRunId ?? derived; } catch {}
      }
      if (!derived) return settle(null);
      settle(derived === runId
        ? { at: Date.now(), state: "ok", derivedRunId: derived }
        : { at: Date.now(), state: "fork", derivedRunId: derived, reason: forkReason(runId, derived) });
    });
  });
  identityProbes.set(runId, { ...(prev?.state ? prev : { at: Date.now() }), inflight });
  return inflight;
}

// The round bar's resume-identity verdict: the latest decided one, refreshed in the background when
// stale (the 1.5s poll picks the new verdict up on a later response). null = unknown/irrelevant —
// callers never block on it. Probes only run while the store is idle: they are pointless while a
// loop is live (+/▶ don't spawn then) and must not overlap real work.
function resumeVerdict(run) {
  if (run.status === "running" || !run.launch_json) return null;
  const cached = identityProbes.get(run.id);
  const stale = !cached?.state || Date.now() - cached.at >= IDENTITY_PROBE_TTL_MS;
  if (stale && !cached?.inflight && !runningLaunch() && !activeWorker()) {
    try { probeResumeIdentity(run.id).catch(() => {}); } catch {}
  }
  return cached?.state
    ? { state: cached.state, derivedRunId: cached.derivedRunId, reason: cached.reason ?? null, checkedAt: new Date(cached.at).toISOString() }
    : null;
}

async function startLaunch(opts, cfg) {
  // "Add rounds" (additive): RAISE the run's round cap. The loop re-reads the cap each round, so a running
  // loop just continues to the higher cap — no second process (single DB writer, design §5). Only when no
  // loop is live do we spawn a resume to drive toward the new cap. This is handled BEFORE the "already in
  // progress" guard below, precisely so you can add rounds again while rounds are still running.
  let kind = "manual";
  let additiveRunId = null;
  if (opts.additive) {
    if (!opts.runId) return { ok: false, error: "additive: pick a run to add rounds to" };
    const add = Math.floor(Number(opts.addRounds));
    // addRounds 0 = "resume toward the ALREADY-raised cap" (the settings drawer sets the cap on a parked
    // run without spending; ▶ resume then drives toward it) — only meaningful when rounds remain below it.
    if (!(add >= 0)) return { ok: false, error: "additive: choose how many more rounds (≥ 0)" };
    const r = additiveSpec(CURRENT.db, opts.runId);
    if (!r.ok) return r;
    // Raise the cap monotonically. "Add" stacks on the CURRENT cap (so adding again mid-run accumulates),
    // falling back to the rounds already run for a legacy run that has no stored cap yet.
    const curTarget = CURRENT.db.roundsTarget(opts.runId);
    const newTarget = (curTarget != null ? curTarget : r.maxRound) + add;
    if (add === 0 && newTarget <= r.maxRound) return { ok: false, error: "cap already reached — add rounds to continue" };
    const active = activeWorker();
    if (runningLaunch() || active || otherStoreWorker()) {
      // A loop is alive — it picks up the higher cap on its next round. Don't spawn a second writer.
      CURRENT.db.bumpRoundsTarget(opts.runId, newTarget);
      const thisRunning = runningLaunch()?.runId === opts.runId || active?.run_id === opts.runId;
      return {
        ok: true, bumped: true, runId: opts.runId, roundsTarget: newTarget, addRounds: add,
        message: thisRunning
          ? `cap raised to ${newTarget} rounds — the running loop will continue`
          : `cap raised to ${newTarget} rounds — another worker is active; resume this run after it finishes`,
      };
    }
    // No live loop → this click spawns a resume. Verify the replay still derives THIS run id first
    // (zero-spend probe of the same argv): an identity fork gets a clean refusal here — without
    // bumping the cap of a run that can never resume — instead of a child dead on startup. An
    // inconclusive probe falls through; the child then surfaces the real error in the launch tail.
    const verdict = await probeResumeIdentity(opts.runId);
    if (verdict?.state === "fork") return { ok: false, error: verdict.reason };
    CURRENT.db.bumpRoundsTarget(opts.runId, newTarget);
    kind = "additive";
    additiveRunId = opts.runId;
    opts = { ...additiveReplayOptions(r.spec, newTarget), resumeRunId: additiveRunId };
  } else if (opts.testRun) {
    // "Run test" (the on-demand test timeline): spawn `run.mjs --test-run <runId> --suite <suite>` to
    // evaluate the run's CHAMPION LINEAGE (seed → current champion; already-measured points are
    // skipped, so it's incremental) on the picked suite, one test_runs row per lineage point. Serialized
    // with mutation by the same single-launch guard below ("no parallel testing and building") plus the
    // child's own run.status check (covers loops started outside this server).
    const run = CURRENT.db.runById(opts.testRun);
    if (!run) return { ok: false, error: "no such run" };
    kind = "test";
    additiveRunId = opts.testRun; // the launch card + live tail attach to this run
    opts = { ...opts, real: opts.real !== false };
  }

  const unsafe = unsafeLaunchField(opts);
  if (unsafe) return { ok: false, error: `${unsafe}: expected a plain name/path value (not a flag or an object)` };

  // Everything past here SPAWNS a loop process — refuse a second concurrent one (single DB writer,
  // and one run at a time GLOBALLY: a worker in any other store blocks too).
  if (runningLaunch() || activeWorker()) return { ok: false, error: "another mutation/test worker is already active in this data store" };
  const busyStore = otherStoreWorker();
  if (busyStore) return { ok: false, error: `another mutation/test worker is already active in store ${busyStore.label} — one run at a time` };

  // Validate the seed skill up front so a bad path fails cleanly here instead of a child that dies on
  // startup. We pass the RESOLVED absolute dir through (loop.js resolves too, but this normalizes it).
  let skillDir = null;
  if (opts.skillDir) {
    const r = resolveSeed(opts.skillDir);
    if (!r.ok) return { ok: false, error: `seed skill: ${r.error}` };
    skillDir = r.dir;
  }
  if (!opts.suite) return { ok: false, error: "suite is required" };
  // Three-way split: every MUTATION launch needs a distinct validation suite (train = the mutator's
  // evidence, validation = ranking + the KEEP/REJECT gate, test = on-demand report). Test launches are
  // exempt — their --suite IS the test suite. Caught here so a legacy "Add rounds" replay gets a clear
  // refusal instead of a child that dies on startup.
  if (kind !== "test") {
    if (!opts.val) {
      return {
        ok: false,
        error: kind === "additive"
          ? "this run predates the required validation suite (validation now ranks and gates every round) — start a fresh run with one"
          : "a validation suite is required — train is the mutator's evidence, validation ranks and gates, test is on-demand",
      };
    }
    if (String(opts.val) === String(opts.suite)) {
      return { ok: false, error: "the validation suite must differ from the training suite" };
    }
  }

  const suiteChecks = kind === "test"
    ? [[opts.suite, "test"]]
    : [[opts.suite, "train"], [opts.val, "val"], ...(opts.holdout ? [[opts.holdout, "test"]] : [])];
  for (const [value, split] of suiteChecks) {
    const checked = validateSuiteArg(cfg, value, split);
    if (!checked.ok) return checked;
  }

  // Preflight the sandbox so a misconfigured mode (e.g. omnigent without WSL2/omnibox) fails fast HERE in
  // the UI, instead of the child silently no-opping every round and exiting "complete" (see omnibox.js).
  const sandbox = opts.sandbox || cfg?.sandbox || "none";
  try {
    makeLauncher({ ...(cfg || {}), sandbox });
  } catch (err) {
    return { ok: false, error: `sandbox “${sandbox}”: ${String(err?.message || err)}` };
  }

  // Composite-gate + strategy + execution knobs (the launcher's "advanced" fields). All optional —
  // each falls back to config.json in loop.js when absent. wCost/wSteps stay as legacy fields to
  // support "Add rounds" replaying old runs; v4 launches from the drawer use `formula`/`strategy`
  // and skip them. minImprovement may legitimately be 0, so we test presence, not truthiness.
  for (const [k, v] of [["wCost", opts.wCost], ["wSteps", opts.wSteps], ["minImprovement", opts.minImprovement], ["gateZ", opts.gateZ]]) {
    if (v != null && !Number.isFinite(Number(v))) return { ok: false, error: `${k} must be a number` };
  }
  if (opts.gateZ != null && Number(opts.gateZ) < 0) return { ok: false, error: "gateZ must be ≥ 0" };
  const metaEvery = opts.metaSkillEvery ?? opts.distillEvery; // distillEvery = legacy launch_json key
  if (metaEvery != null && !(Number.isInteger(Number(metaEvery)) && Number(metaEvery) >= 0)) {
    return { ok: false, error: "metaSkillEvery must be an integer ≥ 0" };
  }
  if (opts.solveAttempts != null && !(Number.isInteger(Number(opts.solveAttempts)) && Number(opts.solveAttempts) >= 1)) {
    return { ok: false, error: "solveAttempts must be an integer ≥ 1" };
  }
  if (opts.solveMinScore != null && !(Number(opts.solveMinScore) >= 0 && Number(opts.solveMinScore) <= 1)) {
    return { ok: false, error: "solveMinScore must be a number in [0, 1]" };
  }
  if (opts.wCost != null && Number(opts.wCost) < 0) return { ok: false, error: "wCost must be ≥ 0" };
  if (opts.wSteps != null && Number(opts.wSteps) < 0) return { ok: false, error: "wSteps must be ≥ 0" };
  for (const [k, v] of [["maxTurns", opts.maxTurns], ["concurrency", opts.concurrency], ["replicates", opts.replicates], ["tests", opts.tests]]) {
    if (v != null && !(Number.isInteger(Number(v)) && Number(v) >= 1)) return { ok: false, error: `${k} must be an integer ≥ 1` };
  }
  if (opts.rounds != null && !(Number.isInteger(Number(opts.rounds)) && Number(opts.rounds) >= 0)) return { ok: false, error: "rounds must be an integer >= 0" };
  if (opts.criticRetries != null && !(Number.isInteger(Number(opts.criticRetries)) && Number(opts.criticRetries) >= 0)) return { ok: false, error: "criticRetries must be an integer >= 0" };
  for (const [k, v] of [
    ["buildTimeoutMs", opts.buildTimeoutMs], ["buildHeartbeatMs", opts.buildHeartbeatMs],
    ["mutateTimeoutMs", opts.mutateTimeoutMs], ["mutateHeartbeatMs", opts.mutateHeartbeatMs],
  ]) if (v != null && !(Number.isFinite(Number(v)) && Number(v) > 0)) return { ok: false, error: `${k} must be a finite number > 0` };

  // v4: validate strategy + formula shape early so a bad payload doesn't get halfway through the loop.
  if (opts.strategy != null && typeof opts.strategy !== "string") return { ok: false, error: "strategy must be a string id" };
  if (opts.strategy && !["greedy", "branching", "population"].includes(opts.strategy)) {
    return { ok: false, error: `unknown strategy "${opts.strategy}"` };
  }
  if (opts.strategyOpts != null && (typeof opts.strategyOpts !== "object" || Array.isArray(opts.strategyOpts))) {
    return { ok: false, error: "strategyOpts must be a JSON object" };
  }
  const strategyCheck = validateStrategyOptions(opts.strategy || cfg.strategy || "greedy", opts.strategyOpts ?? cfg.strategyOpts ?? {});
  if (!strategyCheck.ok) return strategyCheck;
  if (opts.formula != null) {
    const formulaCheck = validateFormula(opts.formula);
    if (!formulaCheck.ok) return formulaCheck;
    if (typeof opts.formula !== "object" || !Array.isArray(opts.formula.terms) || !opts.formula.terms.length) {
      return { ok: false, error: "formula must be { terms: [ … ] } with at least one term" };
    }
    const nonzero = opts.formula.terms.some((t) => Number(t.coefficient) !== 0);
    if (!nonzero) return { ok: false, error: "formula must have at least one non-zero term" };
  }

  // "New run" (fresh:true): mint the nonce that deriveRunId folds into the identity, so an
  // otherwise-identical experiment gets its OWN run row instead of resuming the existing one.
  if (opts.fresh && !opts.nonce) opts.nonce = freshNonce();

  const args = childArgs(opts, skillDir);
  let child;
  try {
    child = spawn(process.execPath, args, { cwd: PROJECT_ROOT, env: cleanChildEnv() });
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  const l = {
    id: `L${++_launchSeq}`,
    pid: child.pid,
    cmd: `node ${args.join(" ")}`,
    args,
    real: !!opts.real,
    kind,
    runId: additiveRunId,
    startedAt: new Date().toISOString(),
    status: "running",
    code: null,
    tail: [],
    _child: child,
    _storePath: CURRENT.path, // which store this child writes — the exit sweep below must not touch another
  };
  launches.unshift(l);
  child.stdout?.on("data", (d) => pushTail(l, d));
  child.stderr?.on("data", (d) => pushTail(l, d));
  child.on("exit", (code) => {
    l.status = code === 0 ? "exited" : "failed";
    l.code = code;
    // A loop child that dies without finishing (stopLaunch kill, crash, OOM) leaves its run row
    // 'running' forever — only a clean exit reaches finishRun — and the whole UI keeps claiming the
    // run is live. This server owns the child, so settle what it abandoned: any run still marked
    // 'running' in the store it was writing flips to 'failed' (single writer ⇒ they can only be this
    // child's, or older stale rows equally worth settling; a clean exit already settled its row, so
    // this matches nothing). Resume is unaffected — relaunching re-opens the row via markRunRunning.
    // Skipped for test children (they never mark runs 'running') and when the served store was
    // switched since the spawn (rare; the run-status hook still reports that store as STALE).
    if (l.kind !== "test" && l.runId && CURRENT.path === l._storePath) {
      try {
        const r = CURRENT.db.runById(l.runId);
        if (r?.status === "running") CURRENT.db.finishRun(l.runId, "failed");
      } catch { /* best-effort — a locked/switched store just stays stale */ }
    }
  });
  child.on("error", (err) => { l.status = "failed"; pushTail(l, String(err?.message || err)); });
  return { ok: true, launch: publicLaunch(l) };
}

function publicLaunch(l) {
  return { id: l.id, pid: l.pid, cmd: l.cmd, real: l.real, kind: l.kind, runId: l.runId, startedAt: l.startedAt, status: l.status, code: l.code, tail: l.tail.slice(-60) };
}

function revisionToken(db) {
  const launchesRevision = launches.map((l) => `${l.id}:${l.status}:${l.code ?? ""}:${l.tail.length}:${l.runId ?? ""}`).join("|");
  return { ...db.revision(), store: CURRENT.path, launchesRevision };
}

function stopLaunch(id) {
  const l = launches.find((x) => x.id === id);
  if (!l) return { ok: false, error: "no such launch" };
  if (l.status !== "running") return { ok: true, launch: publicLaunch(l) };
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(l.pid)], { stdio: "ignore" });
    else l._child.kill("SIGTERM");
  } catch {}
  if (CURRENT.path === l._storePath) {
    try { CURRENT.db.releaseLeaseForPid(WORK_LEASE_NAME, l.pid); } catch {}
  }
  return { ok: true, launch: publicLaunch(l) };
}

// ── self-restart (the stale banner's "Restart server" button) ─────────────────
// Respawn this dashboard as a detached `node scripts/server.js --db <served store> --port <same port>`
// and exit, so edited server code loads without a terminal round-trip. Refused while anything is live:
// a dashboard-spawned loop child (exiting would lose its handle AND reset the in-memory single-writer
// guard, letting a second writer spawn), or a run marked running in the served store (an in-process
// `run.mjs --suite` loop would die mid-round). The replacement inherits our env (a dry server's fake
// bins persist) but is DETACHED: after the first self-restart the server no longer belongs to the
// launching terminal — Ctrl+C there won't stop it; stop it by killing the node process. In-memory
// launch history (tails of past launches) is lost across a restart; the DB is not.
const BOUND = { server: null, port: null }; // set by startServer — the live http.Server + its bound port
let _restarting = false;

function restartAction() {
  if (_restarting) return { ok: true, restarting: true };
  if (runningLaunch()) return { ok: false, error: "a launched run is in progress — stop it before restarting" };
  const active = activeWorker();
  if (active) return { ok: false, error: `worker ${active.pid ?? "?"}${active.run_id ? ` (run ${active.run_id})` : ""} is active — stop it first` };
  if (!BOUND.server) return { ok: false, error: "no server handle — restart manually" };
  _restarting = true;
  // Let the ok-response flush, then: drop keep-alive connections, stop listening (freeing the port for
  // the replacement), spawn the detached replacement on the SAME port, and exit. A watchdog respawns +
  // exits even if close() stalls on a connection Node can't reap. Order matters: the port must be free
  // before the child binds, or listenWithFallback walks it to the next port and the SPA's reload 404s.
  setTimeout(() => {
    let spawned = false;
    const respawn = () => {
      if (spawned) return;
      spawned = true;
      try { CURRENT.db?.close(); } catch {}
      const serverJs = fileURLToPath(new URL("./server.js", import.meta.url));
      try {
        spawn(process.execPath, [serverJs, "--db", CURRENT.path, "--port", String(BOUND.port)], {
          cwd: PROJECT_ROOT, env: process.env, detached: true, stdio: "ignore",
        }).unref();
      } catch {}
      process.exit(0);
    };
    try { BOUND.server.closeAllConnections?.(); } catch {}
    try { BOUND.server.close(respawn); } catch { respawn(); }
    setTimeout(respawn, 2000).unref();
  }, 300);
  return { ok: true, restarting: true };
}

// Round control (the dashboard's round-controller bar + the settings drawer): adjust a run's live knobs.
//   • add    — raise the cap by N; delegates to startLaunch (additive) so a finished run is also RESUMED.
//   • remove — lower the cap by N, floored at the current round so work in progress isn't undone.
//   • stop   — set the cap to the current round, so the loop finishes THIS round then stops before the next
//              mutation. The loop re-reads the cap each iteration, so all three land at a clean round
//              boundary — no second process, nothing killed mid-build. remove/stop only matter while a loop
//              is alive to read the lowered cap; "add" also covers the not-running case by resuming.
//   • resume — continue a stopped run toward its stored cap (set via "cap" below) if rounds remain,
//              else add one round — so setting a cap while parked and pressing ▶ lands EXACTLY on it.
//   • cap    — set the cap to an EXACT total (`rounds`, 1-based display count), floored at the rounds
//              already run. Live loop: applies at the next round boundary. Parked run: persists, "resume"
//              drives toward it. Does NOT itself resume anything (a settings edit must not spend tokens).
//   • concurrency — set the run's cells-in-flight override (`value`; runs.concurrency_override). The loop
//              re-reads it before every evaluation, so it applies at the next evaluation (never mid-eval)
//              and persists for resume. Same "tiny control write" exception to the single-writer rule as
//              rounds_target.
//   • test-add / test-remove / test-stop — the live TEST bar's controls: adjust runs.tests_target, the
//              CURRENT test session's cap on how many lineage points to measure (the test runner writes
//              it at session start and re-reads it between points, so every move lands at a point
//              boundary — the in-flight point always finishes). Only meaningful while a test worker is
//              alive to read it, so they require one.
function roundControl(opts, cfg) {
  const runId = opts.runId;
  if (!runId) return { ok: false, error: "pick a run" };
  const run = CURRENT.db.runById(runId);
  if (!run) return { ok: false, error: "no such run" };
  if (String(opts.action ?? "").startsWith("test-")) return testControl(opts, run);
  const maxRound = CURRENT.db.attemptsFor(runId).reduce((m, a) => Math.max(m, a.round), 0);
  const curTarget = CURRENT.db.roundsTarget(runId) ?? maxRound;
  const running = run.status === "running"; // a loop is (believed to be) driving this run and reads the cap
  const n = Math.floor(Number(opts.rounds));

  if (opts.action === "add") {
    if (!(n >= 1)) return { ok: false, error: "choose how many rounds to add (≥ 1)" };
    return startLaunch({ additive: true, runId, addRounds: n }, cfg); // raises cap + resumes if not running
  }
  if (opts.action === "resume") {
    if (running) return { ok: false, error: "this run is already running" };
    // Rounds left below the stored cap → resume toward it (addRounds 0); cap spent → the classic "+1".
    return startLaunch({ additive: true, runId, addRounds: curTarget > maxRound ? 0 : 1 }, cfg);
  }
  if (opts.action === "cap") {
    if (!(n >= 1)) return { ok: false, error: "round cap must be ≥ 1 round" };
    const newTarget = Math.max(maxRound, n - 1); // display count → 0-based target, floored at work done
    CURRENT.db.setRoundsTarget(runId, newTarget);
    const floored = newTarget !== n - 1 ? ` (floored at round ${newTarget + 1} — already run)` : "";
    return {
      ok: true, action: "cap", runId, roundsTarget: newTarget,
      message: running
        ? `cap set to ${newTarget + 1} rounds${floored} — the loop picks it up at the next round boundary`
        : `cap set to ${newTarget + 1} rounds${floored} — ▶ resume continues toward it`,
    };
  }
  if (opts.action === "concurrency") {
    const c = Math.floor(Number(opts.value));
    if (!(c >= 1 && c <= 32)) return { ok: false, error: "concurrency must be 1–32" };
    CURRENT.db.setConcurrencyOverride(runId, c);
    return {
      ok: true, action: "concurrency", runId, concurrency: c,
      message: running
        ? `concurrency set to ${c} — applies from the next evaluation`
        : `concurrency set to ${c} — applies when the run resumes`,
    };
  }
  if (opts.action === "remove") {
    if (!(n >= 1)) return { ok: false, error: "choose how many rounds to remove (≥ 1)" };
    const newTarget = Math.max(maxRound, curTarget - n);
    CURRENT.db.setRoundsTarget(runId, newTarget);
    return {
      ok: true, action: "remove", runId, roundsTarget: newTarget,
      message: running
        ? `cap lowered ${curTarget} → ${newTarget} — the running loop will stop after round ${newTarget}`
        : `cap lowered ${curTarget} → ${newTarget}`,
    };
  }
  if (opts.action === "stop") {
    if (!running) return { ok: false, error: "this run isn't running" };
    CURRENT.db.setRoundsTarget(runId, maxRound);
    return {
      ok: true, action: "stop", runId, roundsTarget: maxRound,
      message: `stopping after round ${maxRound} — the current round finishes, then no new mutation`,
    };
  }
  return { ok: false, error: `unknown action ${JSON.stringify(opts.action)}` };
}

// The live test bar's ± / stop (see roundControl's doc block). The session is defined by the running
// test_runs row (its suite + replicate count); `completed` counts the DISTINCT champions already
// complete on that footing — the same done-set rule the test runner itself uses — and the in-flight
// point counts toward every floor (it always finishes; the runner only re-reads the cap between points).
function testControl(opts, run) {
  const runId = run.id;
  // A test worker must be alive to read the cap: a launch this server owns, or (CLI-run tests) a fresh
  // work lease of kind 'test' on this run. Without one the write would be dead — the next session
  // overwrites tests_target from its own --tests.
  const launch = runningLaunch();
  const lease = activeWorker();
  const alive = (launch?.kind === "test" && launch.runId === runId) || (lease?.kind === "test" && lease.run_id === runId);
  if (!alive) return { ok: false, error: "no test is measuring on this run — start one with ▶ Run test" };
  const rows = CURRENT.db.testRunsFor(runId);
  const session = [...rows].reverse().find((t) => t.status === "running") ?? rows[rows.length - 1];
  if (!session) return { ok: false, error: "the test session has no points yet — try again in a moment" };
  const reps = Number(session.replicates ?? run.replicates);
  const completed = new Set(rows
    .filter((t) => t.suite_id === session.suite_id && t.status === "complete" && t.genome_hash
      && Number(t.replicates ?? run.replicates) === reps)
    .map((t) => t.genome_hash)).size;
  const inFlight = rows.some((t) => t.status === "running") ? 1 : 0;
  const floor = completed + inFlight;
  const lineageLen = championLineage(CURRENT.db.attemptsFor(runId)).length;
  const cur = CURRENT.db.testsTarget(runId) ?? floor;

  if (opts.action === "test-add") {
    const newTarget = Math.min(cur + 1, lineageLen);
    if (newTarget === cur) return { ok: false, error: `the whole lineage (${lineageLen} champion${lineageLen === 1 ? "" : "s"}) is already covered` };
    CURRENT.db.setTestsTarget(runId, newTarget);
    return { ok: true, action: "test-add", runId, testsTarget: newTarget, message: `test cap raised to ${newTarget} point${newTarget === 1 ? "" : "s"} — the running test continues toward it` };
  }
  if (opts.action === "test-remove") {
    const newTarget = Math.max(cur - 1, floor);
    if (newTarget === cur) return { ok: false, error: "cannot lower the cap below the points already measured or in flight" };
    CURRENT.db.setTestsTarget(runId, newTarget);
    return { ok: true, action: "test-remove", runId, testsTarget: newTarget, message: `test cap lowered ${cur} → ${newTarget}` };
  }
  if (opts.action === "test-stop") {
    CURRENT.db.setTestsTarget(runId, floor);
    return {
      ok: true, action: "test-stop", runId, testsTarget: floor,
      message: inFlight ? "stopping after the current test point — it finishes, then no new measurement" : "stopping the test",
    };
  }
  return { ok: false, error: `unknown action ${JSON.stringify(opts.action)}` };
}

// Available seed skills for the launcher dropdown: scan the configured `seedRoots` (config.json) for
// folders with a SKILL.md. (demo/ is deliberately NOT scanned — demo/seed-skill-clean is a test
// fixture for the fake-mutator / eval-settle / solve harnesses, not a skill to launch real runs on; it
// stays reachable via a free-typed Custom path.) A root may itself be a skill, OR be a parent folder whose
// direct children are skills (e.g. a personal ~/.claude/skills directory) — both are picked up. Then add
// the seed dirs of PRIOR runs (their launch_json.skillDir) so a skill you've optimized once is one click
// away even when it lives outside the configured roots. Every entry carries a `source` ("discovered" vs
// "run") so the dropdown can group them; results are de-duped (discovered wins) and sorted by name within
// each group. The dropdown is only a shortcut: the launcher also accepts a free-typed path (see
// resolveSeed), so a skill outside all of these is always reachable.
function listSeeds(cfg, db) {
  const seeds = [];
  const seen = new Set();
  const add = (abs, source) => {
    abs = path.resolve(abs);
    if (seen.has(abs)) return;
    let md;
    try { md = fs.readFileSync(path.join(abs, "SKILL.md"), "utf-8"); } catch { return; }
    seen.add(abs);
    const meta = parseSkillFront(md);
    seeds.push({ dir: abs, name: meta.name || path.basename(abs), description: meta.description, source });
  };
  const roots = ((cfg?.seedRoots) || []).map((r) => path.resolve(PROJECT_ROOT, r));
  for (const root of roots) {
    add(root, "discovered"); // a root may itself be a skill…
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory()) add(path.join(root, e.name), "discovered"); // …or a folder of skills
  }
  // Seed dirs of prior runs — deduped against discovered skills and each other by `add`; dirs that no
  // longer exist (or lost their SKILL.md) are silently skipped, as are runs predating launch_json.
  if (db) {
    for (const run of db.listRuns()) {
      if (!run.launch_json) continue;
      let dir;
      try { dir = JSON.parse(run.launch_json).skillDir; } catch { continue; }
      if (dir) add(dir, "run");
    }
  }
  const rank = (s) => (s === "discovered" ? 0 : 1);
  seeds.sort((a, b) => rank(a.source) - rank(b.source) || a.name.localeCompare(b.name));
  return seeds;
}

// Validate a free-typed seed-skill path from the launcher: it must be an existing directory containing
// a SKILL.md. Relative paths resolve against the project root. On success returns the skill's
// name/description so the UI can confirm the right skill BEFORE spending tokens.
function resolveSeed(input) {
  const raw = String(input || "").trim();
  if (!raw) return { ok: false, error: "enter a path to a skill directory" };
  const abs = path.resolve(PROJECT_ROOT, raw);
  let stat;
  try { stat = fs.statSync(abs); } catch { return { ok: false, error: "path does not exist" }; }
  if (!stat.isDirectory()) return { ok: false, error: "not a directory" };
  let md;
  try { md = fs.readFileSync(path.join(abs, "SKILL.md"), "utf-8"); } catch { return { ok: false, error: "no SKILL.md in that directory" }; }
  const meta = parseSkillFront(md);
  return { ok: true, dir: abs, name: meta.name || path.basename(abs), description: meta.description, suites: listSkillSuites(abs) };
}

// The suites a seed skill ships in its OWN eval/ folder — the source of truth for what to optimize on
// (the suite's grader defines the eval fields). Each <skillDir>/eval/<name>/ that holds a suite.md is one
// suite; if eval/ itself is a suite, that single one is returned. Train split first (the default target).
function listSkillSuites(skillDir) {
  const evalRoot = path.join(skillDir, "eval");
  const out = [];
  const add = (dir) => {
    try { const s = loadSuite(dir); out.push({ id: s.suiteId || path.basename(dir), split: s.split, tasks: s.tasks.length, dir }); } catch {}
  };
  if (isSuite(evalRoot)) add(evalRoot);
  else {
    let entries = [];
    try { entries = fs.readdirSync(evalRoot, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) if (e.isDirectory() && isSuite(path.join(evalRoot, e.name))) add(path.join(evalRoot, e.name));
  }
  const rank = (sp) => (sp === "train" ? 0 : sp === "test" ? 1 : sp === "val" ? 2 : 3);
  out.sort((a, b) => rank(a.split) - rank(b.split) || a.id.localeCompare(b.id));
  return out;
}

// ── stores (switchable mutator.db files) ─────────────────────────────────────
// The dashboard serves ONE mutator.db at a time, but a run can live in any --data-dir. So we discover
// every mutator.db under the project (data/, the project root, runs/*, and the configured data dir) and
// let the SPA switch which one is served — so an in-progress run started in another data-dir is one
// click away (the SPA also auto-jumps to a store with a running run when the current one has none).
const CURRENT = { db: null, path: null };

// The genome store lives alongside each mutator.db (<data-dir>/genomes), so it must follow the served
// store — not the process's configured DATA_DIR. (Eval artifacts are absolute paths in the DB, so the
// cell drill-down is already store-correct.)
function genomesDir() {
  return path.join(path.dirname(CURRENT.path || DB_PATH), "genomes");
}

// The mutate scratch dir for the served store — where the loop stages each round's mutate container
// (mutate.js → `<work>/round-<r>/` with the live transcript at `round-<r>/mutate.log`). Follows the
// served store like genomesDir.
function workDir() {
  return path.join(path.dirname(CURRENT.path || DB_PATH), "mutator-work");
}

// Read a round's mutate transcript off disk (the full claude session for that round, streamed live).
// Keyed by round (the on-disk naming), capped for transport. Returns { round, path, text } or null.
function readMutateLog(round, seq = null) {
  const r = String(round).replace(/[^0-9]/g, "");
  if (r === "") return null;
  const s = seq == null ? "" : String(seq).replace(/[^0-9]/g, "");
  // Branching/population siblings stream to round-<r>.c<seq>/mutate.log; greedy writes
  // round-<r>/mutate.log. Prefer the sibling-specific container, fall back to the round-level one,
  // then to the flat `.mutate.log` names of stores predating the container layout.
  const names = s !== ""
    ? [path.join(`round-${r}.c${s}`, "mutate.log"), path.join(`round-${r}`, "mutate.log"), `round-${r}.c${s}.mutate.log`, `round-${r}.mutate.log`]
    : [path.join(`round-${r}`, "mutate.log"), `round-${r}.mutate.log`];
  for (const name of names) {
    const file = path.join(workDir(), name);
    try {
      const t = fs.readFileSync(file, "utf-8");
      const text = t.length > 16000 ? t.slice(0, 8000) + `\n…[${t.length - 16000} chars truncated]…\n` + t.slice(-8000) : t;
      return { round: Number(r), seq: s !== "" ? Number(s) : null, path: file, text };
    } catch { /* try the next candidate */ }
  }
  return null;
}

function storeLabel(abs) {
  const rel = path.relative(PROJECT_ROOT, path.dirname(abs));
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

function discoverStores() {
  const cands = new Set();
  cands.add(path.join(PROJECT_ROOT, "data", "mutator.db"));
  cands.add(path.join(PROJECT_ROOT, "mutator.db"));
  if (process.env.SKILL_EVAL_DATA_DIR) cands.add(path.join(path.resolve(process.env.SKILL_EVAL_DATA_DIR), "mutator.db"));
  if (CURRENT.path) cands.add(path.resolve(CURRENT.path));
  try {
    for (const e of fs.readdirSync(path.join(PROJECT_ROOT, "runs"), { withFileTypes: true }))
      if (e.isDirectory()) cands.add(path.join(PROJECT_ROOT, "runs", e.name, "mutator.db"));
  } catch {}
  // The multi-store home: data/<name>/mutator.db — sibling stores created from the dashboard
  // (/api/store/create) or by hand with --data-dir, each a self-contained data-dir.
  try {
    for (const e of fs.readdirSync(path.join(PROJECT_ROOT, "data"), { withFileTypes: true }))
      if (e.isDirectory()) cands.add(path.join(PROJECT_ROOT, "data", e.name, "mutator.db"));
  } catch {}
  // Any direct child dir of the project that holds a mutator.db is a store too (a past --data-dir like
  // data-verify/ shouldn't vanish from the picker just because this server was started without that env).
  try {
    for (const e of fs.readdirSync(PROJECT_ROOT, { withFileTypes: true }))
      if (e.isDirectory() && e.name !== "node_modules") cands.add(path.join(PROJECT_ROOT, e.name, "mutator.db"));
  } catch {}
  const out = [];
  const seen = new Set();
  for (const c of cands) {
    const abs = path.resolve(c);
    if (seen.has(abs) || !fs.existsSync(abs)) continue;
    seen.add(abs);
    let runs = 0, running = 0;
    if (CURRENT.path && abs === path.resolve(CURRENT.path)) {
      const rows = CURRENT.db.listRuns();
      runs = rows.length; running = rows.filter((r) => r.status === "running").length;
    } else {
      try { const d = openDb(abs); const rows = d.db.prepare(`SELECT status FROM runs`).all(); runs = rows.length; running = rows.filter((r) => r.status === "running").length; d.close(); } catch {}
    }
    out.push({ path: abs, label: storeLabel(abs), runs, running, active: !!CURRENT.path && abs === path.resolve(CURRENT.path) });
  }
  // active first, then those with a running run, then by run count
  out.sort((a, b) => (b.active - a.active) || (b.running - a.running) || (b.runs - a.runs));
  return out;
}

// Create a new self-contained store at data/<name>/ and switch the dashboard to it. openDb mkdirs
// and initializes the db; genomes/, evals/, mutator-work/ grow on first use. Names are single folder
// names under data/. Reserved names guard the ROOT store's own artifact dirs (data/genomes etc.),
// which live as siblings of the store folders.
const RESERVED_STORE_NAMES = new Set(["genomes", "evals", "mutator-work", "solve"]);
function createStore(name) {
  const n = String(name ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n)) {
    return { ok: false, error: "store name: letters, digits, dot, dash, underscore — starting with a letter or digit" };
  }
  if (RESERVED_STORE_NAMES.has(n.toLowerCase())) return { ok: false, error: `data/${n} is reserved for the root store's artifacts` };
  const abs = path.join(PROJECT_ROOT, "data", n, "mutator.db");
  if (fs.existsSync(abs)) return { ok: false, error: `store data/${n} already exists` };
  try { openDb(abs).close(); } catch (err) { return { ok: false, error: String(err?.message || err) }; }
  return switchStore(abs);
}

function switchStore(reqPath) {
  const abs = path.resolve(reqPath || "");
  if (!discoverStores().some((s) => s.path === abs)) return { ok: false, error: "not a known store" };
  if (CURRENT.path && abs === path.resolve(CURRENT.path)) return { ok: true, path: abs, label: storeLabel(abs) };
  const next = openDb(abs);
  try { CURRENT.db?.close(); } catch {}
  CURRENT.db = next; CURRENT.path = abs;
  _skillCache.clear(); // skill names are per-store (different genomes)
  return { ok: true, path: abs, label: storeLabel(abs) };
}

// ── request body (POST) ──────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => {
      let v = {};
      try { v = data ? JSON.parse(data) : {}; } catch {}
      resolve(v && typeof v === "object" && !Array.isArray(v) ? v : {}); // handlers read body.<key>
    });
    req.on("error", () => resolve({}));
  });
}

function handle(req, res, cfg) {
  const db = CURRENT.db;
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return sendJson(res, 400, { error: "bad url" });
  }
  const refused = requestRejection({ method: req.method, remoteAddress: req.socket?.remoteAddress, host: req.headers.host, origin: req.headers.origin });
  if (refused) return sendJson(res, 403, { error: refused });
  // Async branches (POST bodies, cell drill-down) settle outside the try/catch below: route their
  // rejections to a 500 too — an unhandled rejection terminates the whole dashboard process.
  const settle = (promise) => promise.catch((err) => {
    try { if (!res.headersSent) sendJson(res, 500, { error: String(err?.message || err) }); else res.end(); } catch {}
  });
  let p;
  try {
    // Inside the try: a malformed escape (e.g. "/%E0%A4%A") throws URIError, which escaping the
    // request handler would crash the server.
    p = decodeURIComponent(url.pathname);
    if (p === "/api/health") return sendJson(res, 200, { ok: true, service: "skill-mutator", store: storeLabel(CURRENT.path), stale: serverStale(), startedAt: new Date(SERVER_START).toISOString() });

    if (p === "/api/config") {
      return sendJson(res, 200, {
        model: cfg.model,
        mutatorModel: cfg.mutatorModel,
        replicates: cfg.replicates,
        rounds: cfg.rounds,
        maxTurns: cfg.maxTurns,
        concurrency: cfg.concurrency,
        sandbox: cfg.sandbox,
        floor: cfg.floor === true,
        metaSkillEvery: cfg.metaSkillEvery,
        solve: cfg.solve, // tri-state: null = auto (on for --real runs)
        solveAttempts: cfg.solveAttempts,
        solveMinScore: cfg.solveMinScore,
        score: cfg.score,
        pricing: cfg.pricing,
        suites: cfg.suites ?? {},
        seeds: listSeeds(cfg, db),
        models: Object.keys(cfg.pricing?.inputPerMTok ?? {}),
        store: { path: CURRENT.path, label: storeLabel(CURRENT.path) },
      });
    }

    // Validate a free-typed seed-skill path for the launcher (live ✓/✗ feedback before a run).
    if (p === "/api/resolve-seed") return sendJson(res, 200, resolveSeed(url.searchParams.get("path")));

    // ── stores (switch the served mutator.db) ──
    if (p === "/api/stores") return sendJson(res, 200, discoverStores());
    if (p === "/api/store" && req.method === "POST") {
      return settle(readBody(req).then((body) => sendJson(res, 200, switchStore(body.path))));
    }
    if (p === "/api/store/create" && req.method === "POST") {
      return settle(readBody(req).then((body) => sendJson(res, 200, createStore(body.name))));
    }

    if (p === "/api/skills") return sendJson(res, 200, listSkills(db));
    if (p === "/api/runs") return sendJson(res, 200, enrichRuns(db, db.listRuns()));
    if (p === "/api/revision") return sendJson(res, 200, revisionToken(db));

    // ── launcher ──
    if (p === "/api/launches") return sendJson(res, 200, launches.map(publicLaunch));
    if (p === "/api/launch" && req.method === "POST") {
      return settle(readBody(req).then(async (body) => sendJson(res, 200, await startLaunch(body, cfg))));
    }
    if (p === "/api/control" && req.method === "POST") {
      // roundControl's add/resume delegate to the async startLaunch — await covers both shapes.
      return settle(readBody(req).then(async (body) => sendJson(res, 200, await roundControl(body, cfg))));
    }
    if (p === "/api/restart" && req.method === "POST") return sendJson(res, 200, restartAction());

    let m;
    if ((m = p.match(/^\/api\/launch\/([^/]+)\/stop$/)) && req.method === "POST") {
      return sendJson(res, 200, stopLaunch(m[1]));
    }
    if ((m = p.match(/^\/api\/round\/([^/]+)\/([^/]+)$/))) {
      const out = roundView(db, m[1], m[2], url.searchParams.get("split"), url.searchParams.get("seq"), cfg);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such round" });
    }
    if ((m = p.match(/^\/api\/mutate-log\/([^/]+)$/))) {
      const out = readMutateLog(m[1], url.searchParams.get("seq"));
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no transcript on disk for that round" });
    }
    if ((m = p.match(/^\/api\/run\/([^/]+)\/delete$/)) && req.method === "POST") {
      return sendJson(res, 200, deleteRunAction(db, m[1]));
    }
    if ((m = p.match(/^\/api\/run\/([^/]+)\/name$/)) && req.method === "POST") {
      const runId = m[1];
      return settle(readBody(req).then((body) => sendJson(res, 200, setRunNameAction(db, runId, body.name))));
    }
    if ((m = p.match(/^\/api\/run\/(.+)$/))) {
      const out = runDetail(db, m[1], cfg);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such run" });
    }
    if ((m = p.match(/^\/api\/history\/(.+)$/))) {
      return sendJson(res, 200, historyFor(db, m[1], cfg));
    }
    if ((m = p.match(/^\/api\/genome\/([^/]+)\/files$/))) {
      const out = genomeFiles(m[1]);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such genome" });
    }
    if ((m = p.match(/^\/api\/genome\/([^/]+)\/file$/))) {
      const out = readGenomeFile(m[1], url.searchParams.get("path") || "");
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such file" });
    }
    if ((m = p.match(/^\/api\/diff\/([^/]+)$/))) {
      const out = diffVsParent(db, m[1]);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such genome" });
    }
    if ((m = p.match(/^\/api\/genome\/(.+)$/))) {
      if (!isSafeSegment(m[1])) return sendJson(res, 404, { error: "no such genome" });
      return sendJson(res, 200, { hash: m[1], skill: skillMetaOf(m[1]), lineage: db.lineageOf(m[1]) });
    }
    if ((m = p.match(/^\/api\/eval\/(.+)$/))) {
      const out = evalRollup(db, m[1]);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such evaluation" });
    }
    if ((m = p.match(/^\/api\/cell\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/))) {
      return settle(cellDetail(db, m[1], m[2], m[3], m[4]).then((out) =>
        out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such cell" })
      ));
    }
    if (p.startsWith("/api/")) return sendJson(res, 404, { error: "unknown endpoint" });
    return serveStatic(res, p);
  } catch (err) {
    return sendJson(res, 500, { error: String(err?.message || err) });
  }
}

function listenWithFallback(server, startPort, maxTries = 64) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    let tries = 0;
    const cleanup = () => {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
    };
    const onError = (err) => {
      if (err.code === "EADDRINUSE" && ++tries < maxTries) server.listen(++port);
      else {
        cleanup();
        reject(err);
      }
    };
    const onListening = () => {
      cleanup();
      resolve(server.address().port);
    };
    server.on("error", onError);
    server.on("listening", onListening);
    server.listen(port);
  });
}

export async function startServer(db, cfg, dbPath = DB_PATH, preferredPort = null) {
  CURRENT.db = db;
  CURRENT.path = path.resolve(dbPath);
  const server = http.createServer((req, res) => handle(req, res, cfg));
  const port = await listenWithFallback(server, preferredPort ?? cfg.port ?? 5210);
  BOUND.server = server;
  BOUND.port = port;
  return { server, port };
}

// Standalone: serve over a DB (default mutator.db; --db <path> to override). --port pins the start
// port (the self-restart respawn uses it so the replacement lands on the SAME port as the old server).
if (process.argv[1] && path.basename(process.argv[1]) === "server.js") {
  const cfg = loadConfig();
  const i = process.argv.indexOf("--db");
  const dbPath = i !== -1 ? process.argv[i + 1] : DB_PATH;
  const pi = process.argv.indexOf("--port");
  const portArg = pi !== -1 ? Number(process.argv[pi + 1]) : null;
  const db = openDb(dbPath);
  const { port } = await startServer(db, cfg, dbPath, Number.isFinite(portArg) ? portArg : null);
  console.log(`skill-mutator dashboard on http://localhost:${port}  (db: ${dbPath})`);
}
