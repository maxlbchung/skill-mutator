// The mutator dashboard server (design §6, Part C). A zero-dep Node HTTP server serving the static
// SPA (webpages/) + a JSON API over the unified mutator.db. Adapts skill-eval's server.js pattern
// (serveStatic / sendJson / listenWithFallback) but the API + SPA are mutator-native: runs, the
// change history (attempts), genome lineage, and LIVE per-cell status — poll-the-DB liveness (~1s).
// On-disk artifacts (stream.jsonl / result.json / eval.log) are read straight from each evaluation's
// artifacts_dir for the drill-down (the DB indexes the bytes, it does not contain them — §5).
//
// The SPA is four pages (Home / Run Analysis / Lineage / History). This server exposes everything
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
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.js";
import { loadConfig, DB_PATH, GENOMES_DIR, EVALS_DIR, PROJECT_ROOT } from "./config.js";
import { parseStreamMetrics } from "./eval/stream-metrics.js";
import { cellDirName, replicateWidth } from "./eval/cells.js";

const WEB_DIR = fileURLToPath(new URL("./webpages/", import.meta.url));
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

function serveStatic(res, urlPath) {
  // Strip a leading hash route remnant; SPA assets live flat under webpages/ (incl. lib/ and pages/).
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = path.join(WEB_DIR, rel);
  if (!path.resolve(full).startsWith(path.resolve(WEB_DIR))) {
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

// Parse the `name`/`description` from a SKILL.md YAML frontmatter block (best-effort, zero-dep).
function parseSkillFront(md) {
  const out = { name: null, description: null };
  const m = md.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  const block = m ? m[1] : md.slice(0, 600);
  for (const line of block.split(/\r?\n/)) {
    const kv = line.match(/^(name|description)\s*:\s*(.+?)\s*$/i);
    if (kv) out[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const _skillCache = new Map(); // genomeHash -> { name, description }
function skillMetaOf(genomeHash) {
  if (!genomeHash) return { name: null, description: null };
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

// The champion (last accepted, hash-bearing) attempt of a run, as a thin summary.
function championOf(attempts) {
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    if (a.accepted && a.candidate_hash)
      return { round: a.round, hash: a.candidate_hash, eval: a.eval, composite: a.composite };
  }
  return null;
}

// One run row enriched with everything the run/skill pickers need (skill name, round counts, champion).
function enrichRun(db, run) {
  const attempts = db.attemptsFor(run.id);
  return {
    ...run,
    skill_name: skillNameOfRun(run),
    rounds_total: attempts.length,
    rounds_done: attempts.filter((a) => a.composite != null || a.note).length,
    rounds_kept: attempts.filter((a) => a.accepted).length,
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
function runDetail(db, runId) {
  const run = db.runById(runId);
  if (!run) return null;
  const attempts = db.attemptsFor(runId).map((a) => {
    let evaluation = null;
    if (a.candidate_hash) {
      // Prefer the run's OPTIMIZATION suite (the train eval that gated KEEP/REJECT) so a genome that
      // was ALSO evaluated on the holdout doesn't surface the wrong (holdout) cell counts. Fall back
      // to any matching eval if the suite name ≠ the suite.md id (so something still renders).
      const ev =
        db.evaluationFor({ genomeHash: a.candidate_hash, model: run.model, replicates: run.replicates, suiteId: run.suite }) ||
        db.evaluationFor({ genomeHash: a.candidate_hash, model: run.model, replicates: run.replicates });
      if (ev) evaluation = evalRollup(db, ev.id);
    }
    return { ...a, accepted: a.accepted == null ? null : !!a.accepted, evaluation };
  });
  return { run: { ...run, skill_name: skillNameOfRun(run), champion: championOf(attempts) }, attempts };
}

// Drill-down for one cell: resolve its on-disk dir from the evaluation's artifacts_dir, read the live
// stream metrics + tail, the grader result.json, and any eval.log (files-are-truth — §6 popups).
async function cellDetail(db, evalId, condition, task, replicate) {
  const ev = db.evaluationById(evalId);
  if (!ev) return null;
  const row = db.cellRow(evalId, condition, task, replicate);
  const tests = db.testsFor(evalId, condition, task, replicate);
  const detail = { evalId, condition, task, replicate, row, tests, stream: null, result: null, evalLog: null };
  if (ev.artifacts_dir) {
    const width = replicateWidth(ev.replicates);
    const dir = path.join(ev.artifacts_dir, "cells", cellDirName({ model: ev.model, condition, task, replicate: Number(replicate) }, width));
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
  const runs = db.listRuns().map((r) => enrichRun(db, r));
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

// Every completed-evaluation cell for the runs of one skill, tagged with the (run, round, split) it
// belongs to, so the History chart can plot a metric over rounds (iteration) per run (regime), with
// train (the run's suite) vs holdout (the run's holdout) as the two conditions. A genome reused across
// rounds/runs yields one row-set per (run, round, split) it appears in.
function historyFor(db, skill) {
  const runs = db.listRuns().map((r) => enrichRun(db, r)).filter((r) => r.skill_name === skill);
  const rows = [];
  for (const run of runs) {
    for (const a of db.attemptsFor(run.id)) {
      if (!a.candidate_hash) continue;
      for (const [split, suiteId] of [["train", run.suite], ["test", run.holdout]]) {
        if (!suiteId) continue;
        const ev = db.evaluationFor({ genomeHash: a.candidate_hash, model: run.model, replicates: run.replicates, suiteId });
        if (!ev || ev.status !== "complete") continue;
        for (const c of db.cellsFor(ev.id)) {
          if (c.condition !== "skill") continue;
          rows.push({
            run_id: run.id,
            round: a.round,
            genome_hash: a.candidate_hash,
            eval_id: ev.id,
            split,
            suite_id: suiteId,
            created_at: ev.created_at,
            model: ev.model,
            condition: split, // chart "type" reuses skill-eval's skill/control machinery as train/test
            task: c.task,
            replicate: c.replicate,
            score_sum: c.score_sum,
            total: c.total,
            steps: c.steps,
            input_tokens: c.input_tokens,
            cache_creation_tokens: c.cache_creation_tokens,
            cache_read_tokens: c.cache_read_tokens,
            output_tokens: c.output_tokens,
          });
        }
      }
    }
  }
  return { skill, runs: runs.map((r) => ({ id: r.id, suite: r.suite, holdout: r.holdout, model: r.model, replicates: r.replicates, created_at: r.created_at, rounds_total: r.rounds_total })), rows };
}

// ── genome file tree + diff (the mutation made, for Run Analysis) ─────────────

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
  const dir = path.join(genomesDir(), hash);
  if (!fs.existsSync(dir)) return null;
  return { hash, skill: skillMetaOf(hash), files: walkGenome(dir) };
}

function readGenomeFile(hash, rel) {
  const dir = path.resolve(path.join(genomesDir(), hash));
  const full = path.resolve(path.join(dir, rel));
  if (!full.startsWith(dir)) return null;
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

// ── round view (everything the Run Analysis page needs for one round) ─────────
// One round of a run, resolved for a chosen split (train = the run's suite, test = its holdout): the
// attempt row, the candidate + seed (baseline) evaluation rollups for that split, the aggregated
// per-test means, and the diff that IS the mutation. One fetch drives the whole page.
function aggregateTests(db, evalId) {
  const rows = db.db
    .prepare(`SELECT task, name, score FROM tests WHERE eval_id = ? AND condition = 'skill'`)
    .all(evalId);
  const acc = new Map();
  for (const r of rows) {
    const k = `${r.task} ${r.name}`;
    if (!acc.has(k)) acc.set(k, { task: r.task, name: r.name, sum: 0, n: 0 });
    const a = acc.get(k); a.sum += r.score; a.n += 1;
  }
  return [...acc.values()].map((a) => ({ task: a.task, name: a.name, mean: a.n ? a.sum / a.n : null, n: a.n }))
    .sort((x, y) => x.task.localeCompare(y.task) || x.name.localeCompare(y.name));
}

function roundView(db, runId, roundArg, splitParam) {
  const run = db.runById(runId);
  if (!run) return null;
  const attempts = db.attemptsFor(runId);
  const attempt = attempts.find((a) => a.round === Number(roundArg));
  if (!attempt) return null;
  const seed = attempts.find((a) => a.round === 0) || null;
  const splitMap = { train: run.suite, test: run.holdout };

  const anyEval = (hash, suiteId) => hash && suiteId
    ? db.db.prepare(`SELECT 1 FROM evaluations WHERE genome_hash = ? AND suite_id IS ? AND status = 'complete' LIMIT 1`).get(hash, suiteId)
    : null;
  const splits = [];
  for (const sp of ["train", "test"]) if (anyEval(attempt.candidate_hash, splitMap[sp])) splits.push(sp);
  const split = splits.includes(splitParam) ? splitParam : (splits[0] || "train");
  const suiteId = splitMap[split];

  // Every (model, replicates) that produced a COMPLETE eval of the candidate genome on this split —
  // so the page can render one column group per model when the same skill version was scored under
  // more than one model (the run's own model is listed first).
  const modelRows = attempt.candidate_hash && suiteId
    ? db.db.prepare(`SELECT DISTINCT model, replicates FROM evaluations WHERE genome_hash = ? AND suite_id IS ? AND status = 'complete'`).all(attempt.candidate_hash, suiteId)
    : [];
  modelRows.sort((a, b) => (a.model === run.model ? -1 : b.model === run.model ? 1 : a.model.localeCompare(b.model)));

  const rollupBy = (hash, model, replicates) => {
    if (!hash) return null;
    const ev = db.db
      .prepare(`SELECT id FROM evaluations WHERE genome_hash = ? AND suite_id IS ? AND model = ? AND replicates = ? AND status = 'complete' ORDER BY created_at DESC LIMIT 1`)
      .get(hash, suiteId, model, replicates);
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
  const diff = attempt.candidate_hash ? diffVsParent(db, attempt.candidate_hash) : null;

  return {
    run: { ...run, skill_name: skillNameOfRun(run), champion: championOf(attempts) },
    attempt: { ...attempt, accepted: attempt.accepted == null ? null : !!attempt.accepted },
    seed,
    rounds: attempts.map((a) => ({ round: a.round, candidate_hash: a.candidate_hash, accepted: a.accepted == null ? null : !!a.accepted, summary: a.summary, note: a.note })),
    split, splits, suiteId, byModel, diff,
  };
}

// ── run launcher (Home page "run mutations manually") ─────────────────────────
// Spawn run.mjs as a child of this server. The loop writes mutator.db; the dashboard polls it (WAL).
// DRY by default (zero spend, the fakes); `real:true` opts into token spend. One at a time — the loop
// is the single DB writer (design §5), so we refuse to start a second while one is running.

const launches = []; // { id, pid, cmd, args, real, startedAt, status, code, tail:[] }
let _launchSeq = 0;

function runningLaunch() {
  return launches.find((l) => l.status === "running");
}

function pushTail(l, chunk) {
  for (const line of String(chunk).split(/\r?\n/)) {
    if (line === "") continue;
    l.tail.push(line);
  }
  if (l.tail.length > 400) l.tail.splice(0, l.tail.length - 400);
}

function startLaunch(opts) {
  if (runningLaunch()) return { ok: false, error: "a run is already in progress" };
  const args = ["run.mjs"];
  if (opts.real) args.push("--real");
  if (opts.skillDir) args.push("--skill-dir", opts.skillDir);
  if (opts.suite) args.push("--suite", opts.suite);
  if (opts.holdout) args.push("--holdout", opts.holdout);
  if (opts.model) args.push("--model", opts.model);
  if (opts.mutatorModel) args.push("--mutator-model", opts.mutatorModel);
  if (opts.replicates) args.push("--replicates", String(opts.replicates));
  if (opts.rounds) args.push("--rounds", String(opts.rounds));
  if (opts.keep) args.push("--keep");
  if (!opts.suite) return { ok: false, error: "suite is required" };

  let child;
  try {
    child = spawn(process.execPath, args, { cwd: PROJECT_ROOT, env: process.env });
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  const l = {
    id: `L${++_launchSeq}`,
    pid: child.pid,
    cmd: `node ${args.join(" ")}`,
    args,
    real: !!opts.real,
    startedAt: new Date().toISOString(),
    status: "running",
    code: null,
    tail: [],
    _child: child,
  };
  launches.unshift(l);
  child.stdout?.on("data", (d) => pushTail(l, d));
  child.stderr?.on("data", (d) => pushTail(l, d));
  child.on("exit", (code) => { l.status = code === 0 ? "exited" : "failed"; l.code = code; });
  child.on("error", (err) => { l.status = "failed"; pushTail(l, String(err?.message || err)); });
  return { ok: true, launch: publicLaunch(l) };
}

function publicLaunch(l) {
  return { id: l.id, pid: l.pid, cmd: l.cmd, real: l.real, startedAt: l.startedAt, status: l.status, code: l.code, tail: l.tail.slice(-60) };
}

function stopLaunch(id) {
  const l = launches.find((x) => x.id === id);
  if (!l) return { ok: false, error: "no such launch" };
  if (l.status !== "running") return { ok: true, launch: publicLaunch(l) };
  try { l._child.kill(); } catch {}
  return { ok: true, launch: publicLaunch(l) };
}

// Available seed skills: scan demo/ (and any *seed*/ dirs) for folders with a SKILL.md.
function listSeeds() {
  const seeds = [];
  const roots = [path.join(PROJECT_ROOT, "demo")];
  const scan = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const abs = path.join(dir, e.name);
      if (fs.existsSync(path.join(abs, "SKILL.md"))) {
        const meta = parseSkillFront(fs.readFileSync(path.join(abs, "SKILL.md"), "utf-8"));
        seeds.push({ dir: abs, name: meta.name || e.name, description: meta.description });
      }
    }
  };
  for (const r of roots) scan(r);
  return seeds;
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
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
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
  const p = decodeURIComponent(url.pathname);
  try {
    if (p === "/api/health") return sendJson(res, 200, { ok: true, service: "skill-mutator", store: storeLabel(CURRENT.path) });

    if (p === "/api/config") {
      return sendJson(res, 200, {
        model: cfg.model,
        mutatorModel: cfg.mutatorModel,
        replicates: cfg.replicates,
        rounds: cfg.rounds,
        sandbox: cfg.sandbox,
        score: cfg.score,
        pricing: cfg.pricing,
        suites: cfg.suites ?? {},
        seeds: listSeeds(),
        models: Object.keys(cfg.pricing?.inputPerMTok ?? {}),
        store: { path: CURRENT.path, label: storeLabel(CURRENT.path) },
      });
    }

    // ── stores (switch the served mutator.db) ──
    if (p === "/api/stores") return sendJson(res, 200, discoverStores());
    if (p === "/api/store" && req.method === "POST") {
      return readBody(req).then((body) => sendJson(res, 200, switchStore(body.path)));
    }

    if (p === "/api/skills") return sendJson(res, 200, listSkills(db));
    if (p === "/api/runs") return sendJson(res, 200, db.listRuns().map((r) => enrichRun(db, r)));

    // ── launcher ──
    if (p === "/api/launches") return sendJson(res, 200, launches.map(publicLaunch));
    if (p === "/api/launch" && req.method === "POST") {
      return readBody(req).then((body) => sendJson(res, 200, startLaunch(body)));
    }

    let m;
    if ((m = p.match(/^\/api\/launch\/([^/]+)\/stop$/)) && req.method === "POST") {
      return sendJson(res, 200, stopLaunch(m[1]));
    }
    if ((m = p.match(/^\/api\/round\/([^/]+)\/([^/]+)$/))) {
      const out = roundView(db, m[1], m[2], url.searchParams.get("split"));
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such round" });
    }
    if ((m = p.match(/^\/api\/run\/(.+)$/))) {
      const out = runDetail(db, m[1]);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such run" });
    }
    if ((m = p.match(/^\/api\/history\/(.+)$/))) {
      return sendJson(res, 200, historyFor(db, m[1]));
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
      return sendJson(res, 200, { hash: m[1], skill: skillMetaOf(m[1]), lineage: db.lineageOf(m[1]) });
    }
    if ((m = p.match(/^\/api\/eval\/(.+)$/))) {
      const out = evalRollup(db, m[1]);
      return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such evaluation" });
    }
    if ((m = p.match(/^\/api\/cell\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/))) {
      return cellDetail(db, m[1], m[2], m[3], m[4]).then((out) =>
        out ? sendJson(res, 200, out) : sendJson(res, 404, { error: "no such cell" })
      );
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

export async function startServer(db, cfg, dbPath = DB_PATH) {
  CURRENT.db = db;
  CURRENT.path = path.resolve(dbPath);
  const server = http.createServer((req, res) => handle(req, res, cfg));
  const port = await listenWithFallback(server, cfg.port ?? 5210);
  return { server, port };
}

// Standalone: serve over a DB (default mutator.db; --db <path> to override).
if (process.argv[1] && path.basename(process.argv[1]) === "server.js") {
  const cfg = loadConfig();
  const i = process.argv.indexOf("--db");
  const dbPath = i !== -1 ? process.argv[i + 1] : DB_PATH;
  const db = openDb(dbPath);
  const { port } = await startServer(db, cfg, dbPath);
  console.log(`skill-mutator dashboard on http://localhost:${port}  (db: ${dbPath})`);
}
