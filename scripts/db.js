// The unified store (design §5, Part B). ONE SQLite file (mutator.db) via node:sqlite, owned by the
// mutator. Replaces skill-eval's index.db AND history.json AND the implicit genome lineage. Single
// writer (the serial loop) → no concurrency story beyond WAL.
//
// Tables: runs (one mutation run) · attempts (the change history, was history.json) · evaluations
// (one (genome, suite) evaluation, was a "session") · cells (per (eval, condition, task, replicate),
// was cell_metrics) · tests (per-test scores, drill-down) · genomes (content-addressed lineage).
//
// Row-first, not row-last (design §5): insertEvaluation opens the evaluation 'running' AND seeds every
// cell 'pending' in one transaction, so the dashboard animates real status transitions AND a crash is
// recoverable from the same rows (resume re-runs only the not-yet-'complete' cells). An evaluation is
// a cache hit only once finishEvaluation marks it 'complete'; a half-built one is resumed, never reused.
//
// The DB indexes the bytes, it does not contain them (design §5): transcripts (stream.jsonl),
// result.json, eval.log, prompts, and genome / cell file-trees stay on disk; every cells row resolves
// its artifacts via the evaluation's artifacts_dir.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { cells as enumerateCells } from "./eval/cells.js";

const DDL = `
CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,
  suite         TEXT,
  holdout       TEXT,
  model         TEXT,
  mutator_model TEXT,
  replicates    INTEGER,
  weights_json  TEXT,
  seed_hash     TEXT,
  ref_cost      REAL,
  ref_steps     REAL,
  status        TEXT,
  created_at    TEXT,
  ended_at      TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  run_id        TEXT NOT NULL,
  round         INTEGER NOT NULL,
  candidate_hash TEXT,
  parent_hash   TEXT,
  summary       TEXT,
  reasoning     TEXT,
  eval          REAL,
  cost          REAL,
  steps         REAL,
  composite     REAL,
  d_eval        REAL,
  d_cost        REAL,
  d_steps       REAL,
  d_composite   REAL,
  accepted      INTEGER,
  note          TEXT,
  created_at    TEXT,
  PRIMARY KEY (run_id, round)
);

CREATE TABLE IF NOT EXISTS evaluations (
  id            TEXT PRIMARY KEY,
  genome_hash   TEXT NOT NULL,
  suite_id      TEXT,
  split         TEXT,
  model         TEXT,
  replicates    INTEGER,
  status        TEXT,
  artifacts_dir TEXT,
  created_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_eval_genome ON evaluations(genome_hash, suite_id, split, model, replicates);

CREATE TABLE IF NOT EXISTS cells (
  eval_id               TEXT NOT NULL,
  condition             TEXT NOT NULL DEFAULT 'skill',
  task                  TEXT NOT NULL,
  replicate             INTEGER NOT NULL,
  score_sum             REAL,
  total                 INTEGER,
  input_tokens          INTEGER,
  cache_creation_tokens INTEGER,
  cache_read_tokens     INTEGER,
  output_tokens         INTEGER,
  steps                 INTEGER,
  status                TEXT,
  PRIMARY KEY (eval_id, condition, task, replicate)
);
CREATE INDEX IF NOT EXISTS idx_cells_eval ON cells(eval_id);

CREATE TABLE IF NOT EXISTS tests (
  eval_id   TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT 'skill',
  task      TEXT,
  replicate INTEGER,
  name      TEXT,
  score     REAL,
  PRIMARY KEY (eval_id, condition, task, replicate, name)
);

CREATE TABLE IF NOT EXISTS genomes (
  hash        TEXT PRIMARY KEY,
  parent_hash TEXT,
  created_at  TEXT
);
`;

const nowIso = () => new Date().toISOString();

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(DDL);
  return new Db(db);
}

class Db {
  constructor(db) {
    this.db = db;
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  // ---- runs ----------------------------------------------------------------

  startRun(run) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO runs
           (id, suite, holdout, model, mutator_model, replicates, weights_json, seed_hash,
            ref_cost, ref_steps, status, created_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.suite ?? null,
        run.holdout ?? null,
        run.model ?? null,
        run.mutatorModel ?? null,
        run.replicates ?? null,
        run.weights ? JSON.stringify(run.weights) : null,
        run.seedHash ?? null,
        run.refCost ?? null,
        run.refSteps ?? null,
        run.status ?? "running",
        run.createdAt ?? nowIso(),
        run.endedAt ?? null
      );
    return run.id;
  }

  updateRunRef(id, { seedHash, refCost, refSteps }) {
    this.db
      .prepare(`UPDATE runs SET seed_hash = COALESCE(?, seed_hash), ref_cost = ?, ref_steps = ? WHERE id = ?`)
      .run(seedHash ?? null, refCost ?? null, refSteps ?? null, id);
  }

  finishRun(id, status = "complete", endedAt = nowIso()) {
    this.db.prepare(`UPDATE runs SET status = ?, ended_at = ? WHERE id = ?`).run(status, endedAt, id);
  }

  // ---- attempts (the change history) ---------------------------------------

  // Insert the round's row. Called right after mutate+critic+commit (before/at eval), so the
  // dashboard sees a live round node; the scores/verdict land later via setAttemptOutcome.
  recordAttempt(a) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO attempts
           (run_id, round, candidate_hash, parent_hash, summary, reasoning,
            eval, cost, steps, composite, d_eval, d_cost, d_steps, d_composite,
            accepted, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        a.runId,
        a.round,
        a.candidateHash ?? null,
        a.parentHash ?? null,
        a.summary ?? null,
        a.reasoning ?? null,
        a.scores?.eval ?? null,
        a.scores?.cost ?? null,
        a.scores?.steps ?? null,
        a.scores?.composite ?? null,
        a.deltas?.eval ?? null,
        a.deltas?.cost ?? null,
        a.deltas?.steps ?? null,
        a.deltas?.composite ?? null,
        a.accepted == null ? null : a.accepted ? 1 : 0,
        a.note ?? null,
        a.createdAt ?? nowIso()
      );
  }

  setAttemptOutcome(runId, round, { scores, deltas, accepted, note } = {}) {
    this.db
      .prepare(
        `UPDATE attempts
            SET eval = ?, cost = ?, steps = ?, composite = ?,
                d_eval = ?, d_cost = ?, d_steps = ?, d_composite = ?,
                accepted = ?, note = COALESCE(?, note)
          WHERE run_id = ? AND round = ?`
      )
      .run(
        scores?.eval ?? null,
        scores?.cost ?? null,
        scores?.steps ?? null,
        scores?.composite ?? null,
        deltas?.eval ?? null,
        deltas?.cost ?? null,
        deltas?.steps ?? null,
        deltas?.composite ?? null,
        accepted == null ? null : accepted ? 1 : 0,
        note ?? null,
        runId,
        round
      );
  }

  // ---- evaluations + cells -------------------------------------------------

  // Open an evaluation 'running' AND seed every cell 'pending' atomically (row-first). Returns evalId.
  // `conditions` defaults to ['skill']. Cell identity = (condition, task, replicate) — model/replicates
  // live on the evaluation row, not the cells (design §5).
  insertEvaluation({ genomeHash, suiteId = null, split = null, model, replicates, conditions = ["skill"], tasks, artifactsDir = null }) {
    const evalId = crypto.randomBytes(12).toString("hex");
    const cfgLike = { matrix: { models: [model], conditions, replicates } };
    const cellList = enumerateCells(cfgLike, tasks);
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO evaluations (id, genome_hash, suite_id, split, model, replicates, status, artifacts_dir, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`
        )
        .run(evalId, genomeHash, suiteId, split, model, replicates, artifactsDir, nowIso());
      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO cells (eval_id, condition, task, replicate, status) VALUES (?, ?, ?, ?, 'pending')`
      );
      for (const c of cellList) ins.run(evalId, c.condition, c.task, c.replicate);
    });
    return evalId;
  }

  setCellStatus(evalId, cell, status) {
    this.db
      .prepare(`UPDATE cells SET status = ? WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`)
      .run(status, evalId, cell.condition ?? "skill", cell.task, cell.replicate);
  }

  // Build-end: the four raw token counts + steps, plus the post-build status ('grading' = built OK,
  // grade owed; 'failed' = build failed).
  writeCellBuild(evalId, cell, m, status) {
    this.db
      .prepare(
        `UPDATE cells
            SET input_tokens = ?, cache_creation_tokens = ?, cache_read_tokens = ?, output_tokens = ?,
                steps = ?, status = ?
          WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`
      )
      .run(
        m.input_tokens ?? 0,
        m.cache_creation_tokens ?? 0,
        m.cache_read_tokens ?? 0,
        m.output_tokens ?? 0,
        m.steps ?? 0,
        status,
        evalId,
        cell.condition ?? "skill",
        cell.task,
        cell.replicate
      );
  }

  // Test-end: insert per-test rows + settle the cell to 'complete'. `tests` is [{name,score}].
  ingestCellTests(evalId, cell, { scoreSum, total, tests }) {
    const cond = cell.condition ?? "skill";
    const ins = this.db.prepare(
      `INSERT OR REPLACE INTO tests (eval_id, condition, task, replicate, name, score) VALUES (?, ?, ?, ?, ?, ?)`
    );
    this.transaction(() => {
      for (const t of tests) ins.run(evalId, cond, cell.task, cell.replicate, t.name, t.score);
      this.db
        .prepare(
          `UPDATE cells SET score_sum = ?, total = ?, status = 'complete'
            WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`
        )
        .run(scoreSum, total, evalId, cond, cell.task, cell.replicate);
    });
  }

  // Mark the evaluation complete; any cell still pending/null when it ends crashed → failed.
  finishEvaluation(evalId) {
    this.transaction(() => {
      this.db
        .prepare(`UPDATE cells SET status = 'failed' WHERE eval_id = ? AND (status IS NULL OR status = 'pending')`)
        .run(evalId);
      this.db.prepare(`UPDATE evaluations SET status = 'complete' WHERE id = ?`).run(evalId);
    });
  }

  // Resume primitive (design §5). Keyed on the FULL identity (genome+suite+split+model+replicates) —
  // because v2 dropped skill-eval's per-cell model/replicate guard, a different-model cached eval must
  // NOT be reused. Returns:
  //   { evalId, status:'complete', pendingCells:[] }      → cache hit (reuse, score directly)
  //   { evalId, status:'running',  pendingCells:[...] }   → resume (re-run only the unfinished cells)
  //   null                                                → nothing to reuse/resume
  completeEvaluation({ genomeHash, suiteId = null, split = null, model, replicates }) {
    const find = (status) =>
      this.db
        .prepare(
          `SELECT id FROM evaluations
            WHERE genome_hash = ? AND suite_id IS ? AND split IS ? AND model = ? AND replicates = ? AND status = ?
            ORDER BY created_at DESC LIMIT 1`
        )
        .get(genomeHash, suiteId, split, model, replicates, status);

    const complete = find("complete");
    if (complete) return { evalId: complete.id, status: "complete", pendingCells: [] };

    const running = find("running");
    if (running) {
      const pendingCells = this.db
        .prepare(`SELECT condition, task, replicate FROM cells WHERE eval_id = ? AND status <> 'complete'`)
        .all(running.id);
      return { evalId: running.id, status: "running", pendingCells };
    }
    return null;
  }

  // What score.js reads: the evaluation's cells, each joined to the evaluation's model (cells don't
  // store the model; cost.js needs it for the per-model rate).
  cellsFor(evalId) {
    return this.db
      .prepare(`SELECT c.*, e.model AS model FROM cells c JOIN evaluations e ON e.id = c.eval_id WHERE c.eval_id = ?`)
      .all(evalId);
  }

  // ---- genomes (lineage) ---------------------------------------------------

  insertGenome(hash, parentHash = null) {
    this.db
      .prepare(`INSERT OR IGNORE INTO genomes (hash, parent_hash, created_at) VALUES (?, ?, ?)`)
      .run(hash, parentHash ?? null, nowIso());
  }

  // The ancestor chain of a genome (self → root), via the parent_hash CTE.
  lineageOf(hash) {
    return this.db
      .prepare(
        `WITH RECURSIVE anc(hash, parent_hash, created_at, depth) AS (
           SELECT hash, parent_hash, created_at, 0 FROM genomes WHERE hash = ?
           UNION ALL
           SELECT g.hash, g.parent_hash, g.created_at, anc.depth + 1
             FROM genomes g JOIN anc ON g.hash = anc.parent_hash
         )
         SELECT hash, parent_hash, created_at, depth FROM anc ORDER BY depth`
      )
      .all(hash);
  }

  // ---- dashboard readers ---------------------------------------------------

  listRuns() {
    return this.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC`).all();
  }
  runById(id) {
    return this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) ?? null;
  }
  latestRun() {
    return this.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT 1`).get() ?? null;
  }
  attemptsFor(runId) {
    return this.db.prepare(`SELECT * FROM attempts WHERE run_id = ? ORDER BY round`).all(runId);
  }
  allGenomes() {
    return this.db.prepare(`SELECT * FROM genomes ORDER BY created_at`).all();
  }

  // The newest evaluation matching a (genome, model, replicates) — used by the dashboard to attach a
  // round's live cells to its attempt (which carries candidate_hash = genome_hash). split optional.
  evaluationFor({ genomeHash, model, replicates, suiteId = undefined, split = undefined }) {
    const clauses = ["genome_hash = ?", "model = ?", "replicates = ?"];
    const params = [genomeHash, model, replicates];
    if (suiteId !== undefined) { clauses.push("suite_id IS ?"); params.push(suiteId); }
    if (split !== undefined) { clauses.push("split IS ?"); params.push(split); }
    return (
      this.db
        .prepare(`SELECT * FROM evaluations WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 1`)
        .get(...params) ?? null
    );
  }
  evaluationById(id) {
    return this.db.prepare(`SELECT * FROM evaluations WHERE id = ?`).get(id) ?? null;
  }
  cellRow(evalId, condition, task, replicate) {
    return (
      this.db
        .prepare(`SELECT * FROM cells WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`)
        .get(evalId, condition, task, replicate) ?? null
    );
  }
  testsFor(evalId, condition, task, replicate) {
    return this.db
      .prepare(`SELECT * FROM tests WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`)
      .all(evalId, condition, task, replicate);
  }

  // A compact roll-up of an evaluation for the dashboard: cell statuses + the skill-cell means.
  rollup(evalId) {
    const ev = this.evaluationById(evalId);
    if (!ev) return null;
    const cells = this.db.prepare(`SELECT * FROM cells WHERE eval_id = ?`).all(evalId);
    const byStatus = {};
    for (const c of cells) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    return { evaluation: ev, total: cells.length, byStatus, cells };
  }
}

export { Db };
