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
// a cache hit only once finishEvaluation marks it 'complete' — which it earns only with EVERY cell
// complete; one settled with failures is 'partial' and, like a half-built 'running' one, is resumed
// (its failed cells re-run), never reused as a clean measurement.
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
  val           TEXT,
  holdout       TEXT,
  model         TEXT,
  models        TEXT,
  mutator_model TEXT,
  replicates    INTEGER,
  weights_json  TEXT,
  seed_hash     TEXT,
  status        TEXT,
  launch_json   TEXT,
  suite_fingerprints TEXT,
  solve_identity TEXT,
  created_at    TEXT,
  ended_at      TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  run_id        TEXT NOT NULL,
  round         INTEGER NOT NULL,
  sequence      INTEGER NOT NULL DEFAULT 0,
  candidate_hash TEXT,
  parent_hash   TEXT,
  ref_hashes    TEXT,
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
  val_composite REAL,
  accepted      INTEGER,
  note          TEXT,
  sibling_group TEXT,
  strategy_role TEXT,
  pool_snapshot TEXT,
  created_at    TEXT,
  PRIMARY KEY (run_id, round, sequence)
);

CREATE TABLE IF NOT EXISTS evaluations (
  id            TEXT PRIMARY KEY,
  genome_hash   TEXT NOT NULL,
  suite_id      TEXT,
  split         TEXT,
  model         TEXT,
  replicates    INTEGER,
  eval_fingerprint TEXT,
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
  outcome               TEXT,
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

CREATE TABLE IF NOT EXISTS test_runs (
  run_id      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  suite_id    TEXT,
  genome_hash TEXT,
  round       INTEGER,
  replicates  INTEGER,
  status      TEXT,
  created_at  TEXT,
  ended_at    TEXT,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS excerpts (
  eval_id   TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT 'skill',
  task      TEXT NOT NULL,
  replicate INTEGER NOT NULL,
  excerpt   TEXT,
  PRIMARY KEY (eval_id, condition, task, replicate)
);

CREATE TABLE IF NOT EXISTS solutions (
  run_id          TEXT NOT NULL,
  task            TEXT NOT NULL,
  attempt         INTEGER NOT NULL,
  score           REAL,
  score_sum       REAL,
  total           INTEGER,
  cost            REAL,
  steps           INTEGER,
  status          TEXT,
  best            INTEGER NOT NULL DEFAULT 0,
  evidence        TEXT,
  transcript_path TEXT,
  cell_dir        TEXT,
  tests_json      TEXT,
  created_at      TEXT,
  PRIMARY KEY (run_id, task, attempt)
);

CREATE TABLE IF NOT EXISTS work_leases (
  name         TEXT PRIMARY KEY,
  owner        TEXT NOT NULL,
  pid          INTEGER,
  run_id       TEXT,
  kind         TEXT,
  heartbeat_at INTEGER NOT NULL
);
`;

const nowIso = () => new Date().toISOString();
export const WORK_LEASE_NAME = "worker";
export const WORK_LEASE_TTL_MS = 30000;

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(DDL);
  // Migration: the per-run eval-model SET (comma-joined). `model` stays the primary/headline model for
  // back-compat single-model queries; `models` records every model the average composite gates on.
  try { db.exec(`ALTER TABLE runs ADD COLUMN models TEXT`); } catch {}
  // Migration: launch_json — the exact replay spec (skill dir, suite/holdout, models, replicates, mutator
  // model, sandbox, run-nonce) the loop was started with. The "Add rounds" (additive) launcher replays it
  // verbatim with a higher --rounds so it RESUMES the same run id instead of forking a new one.
  try { db.exec(`ALTER TABLE runs ADD COLUMN launch_json TEXT`); } catch {}
  // Migration: rounds_target — the run's round CAP. The loop runs mutation rounds until it reaches this,
  // re-reading it each round; "Add rounds" RAISES it (server-side), so a running loop simply continues to
  // the higher cap (no second process) and a finished run is resumed toward it. NULL for legacy runs → the
  // loop falls back to its --rounds arg.
  try { db.exec(`ALTER TABLE runs ADD COLUMN rounds_target INTEGER`); } catch {}
  // Migration: concurrency_override — live cells-in-flight override (the settings drawer), same seam as
  // rounds_target: the loop re-reads it before every evaluation, so a change lands at the next evaluation
  // (never mid-eval) and persists for resume. NULL = no override → the launch --concurrency/config value.
  try { db.exec(`ALTER TABLE runs ADD COLUMN concurrency_override INTEGER`); } catch {}
  // Migration: tests_target — the CURRENT test session's cap on lineage points (the dashboard's live
  // test bar ± / stop). Written by the test runner at session start (from --tests) and re-read between
  // points, the same control seam as rounds_target; each new session overwrites it. NULL = no session yet.
  try { db.exec(`ALTER TABLE runs ADD COLUMN tests_target INTEGER`); } catch {}
  // Migration: display_name — the run's user-given name (the dashboard's "run name"). Pure display
  // metadata: never part of run identity (deriveRunId) or the genome; written by the server's name
  // endpoint over the same tiny-control-write seam as rounds_target. NULL = unnamed.
  try { db.exec(`ALTER TABLE runs ADD COLUMN display_name TEXT`); } catch {}
  // v4 migration: strategy + strategy_opts + formula_json ride the run row so replay ("Add rounds") reproduces
  // both the search topology and the value function. NULL on legacy rows (greedy-composite default is implicit).
  try { db.exec(`ALTER TABLE runs ADD COLUMN strategy TEXT`); } catch {}
  try { db.exec(`ALTER TABLE runs ADD COLUMN strategy_opts TEXT`); } catch {}
  try { db.exec(`ALTER TABLE runs ADD COLUMN formula_json TEXT`); } catch {}
  // Migration: val — the run's configured VALIDATION suite (train/val/test — a third on-demand suite
  // slot alongside holdout/test). Never auto-run, same as holdout; just a label + a default for the
  // dashboard's "Run test" picker. NULL on legacy runs (no validation suite was configured).
  try { db.exec(`ALTER TABLE runs ADD COLUMN val TEXT`); } catch {}
  // Migration: meta_md/meta_round — the run's "meta skill" (pipeline §3): cross-round lessons
  // about which KINDS of edits get kept/rejected on this suite, rebuilt from the full attempt log
  // every cfg.metaSkillEvery rounds. Kept OUTSIDE the genome (never evaluated, never in the skill hash);
  // prepended to the mutator briefing. meta_round = the round it was last updated at.
  try { db.exec(`ALTER TABLE runs ADD COLUMN meta_md TEXT`); } catch {}
  try { db.exec(`ALTER TABLE runs ADD COLUMN meta_round INTEGER`); } catch {}
  // Migration: test_runs.replicates — a test run may use its OWN replicate count (e.g. a cheap 2-rep
  // sanity test vs a 10-rep final measurement). NULL on old rows → readers fall back to run.replicates.
  try { db.exec(`ALTER TABLE test_runs ADD COLUMN replicates INTEGER`); } catch {}
  // Migration: solve_status — the one-time solve phase (the mutator model solving the train tasks
  // itself; scripts/solve.js). NULL = never attempted (legacy / solve off), 'running' | 'complete' |
  // 'aborted' (the mutator model never reached solveMinScore — the run was refused).
  try { db.exec(`ALTER TABLE runs ADD COLUMN solve_status TEXT`); } catch {}
  // Cache-contract migrations. Legacy rows intentionally retain NULL and miss the new cache once;
  // treating an old, under-specified identity as reusable would preserve stale measurements.
  try { db.exec(`ALTER TABLE evaluations ADD COLUMN eval_fingerprint TEXT`); } catch {}
  try { db.exec(`ALTER TABLE runs ADD COLUMN solve_identity TEXT`); } catch {}
  // suite_fingerprints ({suite name -> eval_fingerprint}, written by the loop at start/resume) lets the
  // dashboard restrict display lookups to evaluations this run's cache contract actually uses — a row
  // from an older contract or a since-edited suite must render as "pending remeasure", not as this run's
  // result. NULL on legacy runs → display lookups stay unfiltered (their old behavior).
  try { db.exec(`ALTER TABLE runs ADD COLUMN suite_fingerprints TEXT`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_eval_identity ON evaluations(genome_hash, suite_id, split, model, replicates, eval_fingerprint)`); } catch {}
  // Migration: attempts.ref_hashes — the ADDITIONAL merge parents as a JSON array (["<hash>", …]),
  // generalizing the old single parent2_hash column so a strategy can merge from N parents. Existing
  // parent2_hash data is folded in so prior crossover rows keep their lineage metadata; the legacy
  // column itself is left in place on old DBs (nothing reads it) — both ALTER and UPDATE no-op where
  // they don't apply (fresh DBs have ref_hashes in the DDL and no parent2_hash column).
  try { db.exec(`ALTER TABLE attempts ADD COLUMN ref_hashes TEXT`); } catch {}
  // Migration: attempts.val_composite — the candidate's composite on the VALIDATION suite, the scale the
  // gate and the champion rule rank on (eval/cost/steps/composite are TRAIN). NULL on runs recorded before
  // it existed; champion.js then falls back to the last-kept rule.
  try { db.exec(`ALTER TABLE attempts ADD COLUMN val_composite REAL`); } catch {}
  // Migration: cells.outcome — how each cell ended (setCellOutcome). NULL on cells recorded before it existed.
  try { db.exec(`ALTER TABLE cells ADD COLUMN outcome TEXT`); } catch {}
  try { db.exec(`UPDATE attempts SET ref_hashes = json_array(parent2_hash) WHERE parent2_hash IS NOT NULL AND ref_hashes IS NULL`); } catch {}

  // Repair (2026-07-08, run 1ae925a825b04bcf): pre-fix finishEvaluation left cells stuck at
  // 'building'/'grading' when a pool worker died (the row never settled, so the dashboard showed
  // them "still running" forever) and marked evaluations 'complete' regardless of failures (a
  // 5-of-30-cells eval silently became a clean-looking baseline). Settle non-terminal cells of any
  // settled (non-'running') evaluation, then demote 'complete' evaluations that have non-complete
  // cells to 'partial' — the resumable settled-with-failures state finishEvaluation now writes.
  // Idempotent (matches 0 rows once repaired); never touches live ('running') evaluations, so it is
  // safe on every open even while a loop is mid-eval.
  try {
    db.exec(`UPDATE cells SET status = 'failed'
              WHERE status IN ('pending', 'building', 'grading')
                AND eval_id IN (SELECT id FROM evaluations WHERE status <> 'running')`);
    db.exec(`UPDATE evaluations SET status = 'partial'
              WHERE status = 'complete'
                AND id IN (SELECT DISTINCT eval_id FROM cells WHERE status <> 'complete')`);
  } catch {}

  // v4 attempts extension: siblings + crossover + population snapshot. SQLite can't alter a PK in place,
  // so if the existing table is on the old (run_id, round) PK we rebuild it — one-shot, transactional,
  // seeded with sequence=0 so every existing row keeps its identity. New DBs get the extended DDL above
  // directly; the rebuild is only for pre-v4 stores.
  const cols = db.prepare(`PRAGMA table_info(attempts)`).all();
  const hasSequence = cols.some((c) => c.name === "sequence");
  if (!hasSequence && cols.length) {
    db.exec(`
      BEGIN;
      ALTER TABLE attempts RENAME TO attempts_pre_v4;
      CREATE TABLE attempts (
        run_id        TEXT NOT NULL,
        round         INTEGER NOT NULL,
        sequence      INTEGER NOT NULL DEFAULT 0,
        candidate_hash TEXT,
        parent_hash   TEXT,
        ref_hashes    TEXT,
        summary       TEXT,
        reasoning     TEXT,
        eval          REAL, cost REAL, steps REAL, composite REAL,
        d_eval        REAL, d_cost REAL, d_steps REAL, d_composite REAL, val_composite REAL,
        accepted      INTEGER,
        note          TEXT,
        sibling_group TEXT, strategy_role TEXT, pool_snapshot TEXT,
        created_at    TEXT,
        PRIMARY KEY (run_id, round, sequence)
      );
      INSERT INTO attempts
        (run_id, round, sequence, candidate_hash, parent_hash, summary, reasoning,
         eval, cost, steps, composite, d_eval, d_cost, d_steps, d_composite,
         accepted, note, created_at)
        SELECT run_id, round, 0, candidate_hash, parent_hash, summary, reasoning,
               eval, cost, steps, composite, d_eval, d_cost, d_steps, d_composite,
               accepted, note, created_at
          FROM attempts_pre_v4;
      DROP TABLE attempts_pre_v4;
      COMMIT;
    `);
  }
  return new Db(db, path.dirname(path.resolve(dbPath)));
}

class Db {
  constructor(db, storeRoot = null) {
    this.db = db;
    // The store root (the dir holding mutator.db). evaluations.artifacts_dir is stored
    // RELATIVE to it, so a store can be moved or renamed without breaking artifact links;
    // resolveArtifacts() also passes through legacy absolute rows unchanged.
    this.storeRoot = storeRoot;
  }
  close() {
    this.db.close();
  }
  resolveArtifacts(dir) {
    if (!dir) return dir;
    return this.storeRoot ? path.resolve(this.storeRoot, dir) : dir;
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
           (id, suite, val, holdout, model, models, mutator_model, replicates, weights_json, seed_hash,
            status, launch_json, suite_fingerprints, strategy, strategy_opts, formula_json, created_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.suite ?? null,
        run.val ?? null,
        run.holdout ?? null,
        run.model ?? null,
        run.models ? (Array.isArray(run.models) ? run.models.join(",") : run.models) : (run.model ?? null),
        run.mutatorModel ?? null,
        run.replicates ?? null,
        run.weights ? JSON.stringify(run.weights) : null,
        run.seedHash ?? null,
        run.status ?? "running",
        run.launchJson ? (typeof run.launchJson === "string" ? run.launchJson : JSON.stringify(run.launchJson)) : null,
        run.suiteFingerprints ? (typeof run.suiteFingerprints === "string" ? run.suiteFingerprints : JSON.stringify(run.suiteFingerprints)) : null,
        run.strategy ?? null,
        run.strategyOpts ? (typeof run.strategyOpts === "string" ? run.strategyOpts : JSON.stringify(run.strategyOpts)) : null,
        run.formula ? (typeof run.formula === "string" ? run.formula : JSON.stringify(run.formula)) : null,
        run.createdAt ?? nowIso(),
        run.endedAt ?? null
      );
    return run.id;
  }

  finishRun(id, status = "complete", endedAt = nowIso()) {
    this.db.prepare(`UPDATE runs SET status = ?, ended_at = ? WHERE id = ?`).run(status, endedAt, id);
  }

  // Re-open a previously-finished run as 'running' (the "Add rounds" / resume path). The dashboard gates
  // the live launch stream + the banner on the run's status, so a resumed run must read as running again
  // until finishRun settles it back to 'complete'. Clears ended_at so it shows as in-progress.
  markRunRunning(id) {
    this.db.prepare(`UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?`).run(id);
  }

  // Refresh the run's recorded eval-cache fingerprints ({suite name -> eval_fingerprint}) — called by
  // the loop on every start/resume so the map always mirrors what THIS process will evaluate under.
  // The dashboard filters its display lookups by these (see evaluationFor), keeping the round cards in
  // lockstep with the loop's actual cache identity.
  setRunSuiteFingerprints(id, map) {
    this.db
      .prepare(`UPDATE runs SET suite_fingerprints = ? WHERE id = ?`)
      .run(map && Object.keys(map).length ? JSON.stringify(map) : null, id);
  }

  // The run's round CAP (target) — see the rounds_target migration. NULL if unset (legacy / pre-feature).
  roundsTarget(id) {
    const r = this.db.prepare(`SELECT rounds_target FROM runs WHERE id = ?`).get(id);
    return r && r.rounds_target != null ? r.rounds_target : null;
  }

  // Raise the cap to at least `target` (monotonic — MAX never lowers it, so a write can't cap a running
  // loop below where it already is). Used by the loop at start and by "Add rounds" to extend a run.
  bumpRoundsTarget(id, target) {
    this.db.prepare(`UPDATE runs SET rounds_target = MAX(COALESCE(rounds_target, 0), ?) WHERE id = ?`).run(target, id);
  }

  // Set the cap to an EXACT value (may LOWER it). The round control's "remove" / "stop" use this to make a
  // running loop finish early: the loop re-reads rounds_target each round, so lowering it ends the loop at
  // the next round boundary — right before the next mutation. (bumpRoundsTarget only ever raises.)
  setRoundsTarget(id, target) {
    this.db.prepare(`UPDATE runs SET rounds_target = ? WHERE id = ?`).run(target, id);
  }

  // Live concurrency override (see the concurrency_override migration). NULL = no override.
  concurrencyOverride(id) {
    const r = this.db.prepare(`SELECT concurrency_override FROM runs WHERE id = ?`).get(id);
    return r && r.concurrency_override != null ? r.concurrency_override : null;
  }

  setConcurrencyOverride(id, n) {
    this.db.prepare(`UPDATE runs SET concurrency_override = ? WHERE id = ?`).run(n ?? null, id);
  }

  // The CURRENT test session's point cap (see the tests_target migration): stop once this many lineage
  // points are COMPLETE on the session's suite at its replicate count. The test runner re-reads it
  // between points, so the dashboard's ± / stop land at a point boundary — never mid-measurement.
  testsTarget(id) {
    const r = this.db.prepare(`SELECT tests_target FROM runs WHERE id = ?`).get(id);
    return r && r.tests_target != null ? r.tests_target : null;
  }

  setTestsTarget(id, n) {
    this.db.prepare(`UPDATE runs SET tests_target = ? WHERE id = ?`).run(n ?? null, id);
  }

  // The run's user-given display name (see the display_name migration). Pure UI metadata — never part
  // of run identity. NULL clears back to unnamed.
  setDisplayName(id, name) {
    this.db.prepare(`UPDATE runs SET display_name = ? WHERE id = ?`).run(name ?? null, id);
  }

  // The run's meta skill (pipeline §3). Re-written wholesale on each update — the lessons are
  // re-derived from the full attempt log (never incrementally edited), so a wrong lesson can't
  // persist past the next update.
  setRunMeta(runId, metaMd, round) {
    this.db.prepare(`UPDATE runs SET meta_md = ?, meta_round = ? WHERE id = ?`).run(metaMd ?? null, round ?? null, runId);
  }

  // ---- attempts (the change history) ---------------------------------------

  // Insert the round's row. Called right after mutate+critic+commit (before/at eval), so the
  // dashboard sees a live round node; the scores/verdict land later via setAttemptOutcome.
  // v4: `sequence` (default 0 = greedy) makes room for branching/population siblings under a
  // shared (run_id, round) generation; `refHashes` (JSON array of additional merge parents),
  // `siblingGroup`, `strategyRole`, `poolSnapshot` are the strategy-specific extras (all NULL on
  // a greedy row).
  recordAttempt(a) {
    const refHashes = a.refHashes?.length ? JSON.stringify(a.refHashes) : null;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO attempts
           (run_id, round, sequence, candidate_hash, parent_hash, ref_hashes, summary, reasoning,
            eval, cost, steps, composite, d_eval, d_cost, d_steps, d_composite, val_composite,
            accepted, note, sibling_group, strategy_role, pool_snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        a.runId,
        a.round,
        a.sequence ?? 0,
        a.candidateHash ?? null,
        a.parentHash ?? null,
        refHashes,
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
        a.valComposite ?? null,
        a.accepted == null ? null : a.accepted ? 1 : 0,
        a.note ?? null,
        a.siblingGroup ?? null,
        a.strategyRole ?? null,
        a.poolSnapshot ? (typeof a.poolSnapshot === "string" ? a.poolSnapshot : JSON.stringify(a.poolSnapshot)) : null,
        a.createdAt ?? nowIso()
      );
  }

  setAttemptOutcome(runId, round, arg2, arg3) {
    // Back-compat overload: setAttemptOutcome(runId, round, { scores, deltas, accepted, note })
    // is the greedy path (sequence defaults to 0). setAttemptOutcome(runId, round, sequence, { … })
    // is the branching/population path where the caller resolves the specific sibling.
    const sequence = typeof arg2 === "number" ? arg2 : 0;
    // valComposite, like note and poolSnapshot, only ever fills in: omitting it keeps the stored value.
    const { scores, deltas, valComposite, accepted, note, poolSnapshot } = typeof arg2 === "number" ? (arg3 ?? {}) : (arg2 ?? {});
    this.db
      .prepare(
        `UPDATE attempts
            SET eval = ?, cost = ?, steps = ?, composite = ?,
                d_eval = ?, d_cost = ?, d_steps = ?, d_composite = ?,
                val_composite = COALESCE(?, val_composite), accepted = ?, note = COALESCE(?, note),
                pool_snapshot = COALESCE(?, pool_snapshot)
          WHERE run_id = ? AND round = ? AND sequence = ?`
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
        valComposite ?? null,
        accepted == null ? null : accepted ? 1 : 0,
        note ?? null,
        poolSnapshot ? (typeof poolSnapshot === "string" ? poolSnapshot : JSON.stringify(poolSnapshot)) : null,
        runId,
        round,
        sequence
      );
  }

  // ---- test runs (the on-demand test timeline) ------------------------------
  // A test run is one dashboard-triggered "run test" click: the run's CURRENT champion evaluated on a
  // user-chosen test suite. Appended (seq) — never gates or steers the search, and re-testing after
  // more mutation rounds appends a new entry rather than replacing the old one. Scores are NOT stored
  // here: they live in the evaluations/cells the test run created (single source of truth); this table
  // records WHICH (genome, suite) was tested, at which champion round, and whether it finished.

  insertTestRun({ runId, suiteId, genomeHash, round, replicates }) {
    const r = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM test_runs WHERE run_id = ?`).get(runId);
    const seq = r.seq;
    this.db
      .prepare(`INSERT INTO test_runs (run_id, seq, suite_id, genome_hash, round, replicates, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`)
      .run(runId, seq, suiteId ?? null, genomeHash ?? null, round ?? null, replicates ?? null, nowIso());
    return seq;
  }

  finishTestRun(runId, seq, status = "complete", endedAt = nowIso()) {
    this.db.prepare(`UPDATE test_runs SET status = ?, ended_at = ? WHERE run_id = ? AND seq = ?`).run(status, endedAt, runId, seq);
  }

  testRunsFor(runId) {
    return this.db.prepare(`SELECT * FROM test_runs WHERE run_id = ? ORDER BY seq`).all(runId);
  }

  // ---- evaluations + cells -------------------------------------------------

  // Open an evaluation 'running' AND seed every cell 'pending' atomically (row-first). Returns evalId.
  // `conditions` defaults to ['skill']. Cell identity = (condition, task, replicate) — model/replicates
  // live on the evaluation row, not the cells (design §5).
  insertEvaluation({ genomeHash, suiteId = null, split = null, model, replicates, evalFingerprint = null, conditions = ["skill"], tasks, artifactsDir = null }) {
    // Store artifacts_dir relative to the store root (portable stores); readers go through
    // resolveArtifacts(). Dirs outside the store (shouldn't happen) stay absolute.
    if (artifactsDir && this.storeRoot && path.isAbsolute(artifactsDir)) {
      const rel = path.relative(this.storeRoot, artifactsDir);
      if (!rel.startsWith("..")) artifactsDir = rel;
    }
    const evalId = crypto.randomBytes(12).toString("hex");
    const cfgLike = { matrix: { models: [model], conditions, replicates } };
    const cellList = enumerateCells(cfgLike, tasks);
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO evaluations (id, genome_hash, suite_id, split, model, replicates, eval_fingerprint, status, artifacts_dir, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`
        )
        .run(evalId, genomeHash, suiteId, split, model, replicates, evalFingerprint, artifactsDir, nowIso());
      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO cells (eval_id, condition, task, replicate, status) VALUES (?, ?, ?, ?, 'pending')`
      );
      for (const c of cellList) ins.run(evalId, c.condition, c.task, c.replicate);
    });
    return evalId;
  }

  // Seed additional 'pending' cells onto an EXISTING evaluation — the no-skill-floor top-up (design v3
  // §4.2): a seed eval a prior floor-off run already completed `['skill']`-only must gain its `control`
  // cells when --floor is later turned on. INSERT OR IGNORE so the already-complete skill cells are
  // untouched; the caller then runs only the new cells (skip = the complete ones) and re-finishes.
  addCells(evalId, { model, replicates, conditions, tasks }) {
    const cellList = enumerateCells({ matrix: { models: [model], conditions, replicates } }, tasks);
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO cells (eval_id, condition, task, replicate, status) VALUES (?, ?, ?, ?, 'pending')`
    );
    this.transaction(() => { for (const c of cellList) ins.run(evalId, c.condition, c.task, c.replicate); });
  }

  // How the cell's build and grading ended (eval/scheduler.js classifyBuild): why a 'failed' cell was lost,
  // or that a 'complete' one ran out of turns, hung, or crashed the grader.
  setCellOutcome(evalId, cell, outcome) {
    this.db
      .prepare(`UPDATE cells SET outcome = ? WHERE eval_id = ? AND condition = ? AND task = ? AND replicate = ?`)
      .run(outcome == null ? null : String(outcome).slice(0, 500), evalId, cell.condition ?? "skill", cell.task, cell.replicate);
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

  // Remove 'mutating' placeholder rows left by a crash. The loop opens a round's card row-first the
  // moment the mutator starts (candidate_hash NULL + note 'mutating'); every live path REPLACEs it
  // when the mutate ends, so a surviving placeholder means the process died mid-mutate. Deleting it
  // restores today's crash semantics exactly: the resumed loop redoes that round. Real rows are
  // never touched (they have a genome, or a real failure note).
  clearStaleMutating(runId) {
    this.db
      .prepare(`DELETE FROM attempts WHERE run_id = ? AND candidate_hash IS NULL AND note = 'mutating'`)
      .run(runId);
  }

  // Re-open an evaluation for a resume/retry pass: while its cells are being (re-)run it must read
  // 'running' — both so every consumer treats a healing eval EXACTLY like a first-run one (the
  // dashboard's live "grading n/total" state, the openDb stuck-cell repair's "non-running evals
  // never have building cells" invariant), and so a crash mid-heal leaves the standard resumable
  // state. finishEvaluation settles it back to 'complete'/'partial'.
  reopenEvaluation(evalId) {
    this.db.prepare(`UPDATE evaluations SET status = 'running' WHERE id = ?`).run(evalId);
  }

  // Take an evaluation whose cells can't be trusted (its suite changed underneath it) out of reach of the
  // cache: the row stays for inspection, under a fingerprint no lookup will ever ask for.
  retireEvaluation(evalId) {
    this.finishEvaluation(evalId);
    this.db.prepare(`UPDATE evaluations SET status = 'partial', eval_fingerprint = 'retired:' || id WHERE id = ?`).run(evalId);
  }

  // Settle the evaluation: any cell still in a non-terminal state when it ends crashed → failed
  // (including 'building'/'grading' — a pool worker that died mid-cell must not leave a row that
  // reads as "still running" forever). Status is earned, not declared: 'complete' ONLY when every
  // cell completed; any failure settles it 'partial', which completeEvaluation treats as resumable
  // (the failed cells re-run on the next request) and which score readers must not mistake for a
  // clean measurement. Returns the tallies so callers can warn/retry/refuse.
  finishEvaluation(evalId) {
    return this.transaction(() => {
      this.db
        .prepare(
          `UPDATE cells SET status = 'failed'
            WHERE eval_id = ? AND (status IS NULL OR status IN ('pending', 'building', 'grading'))`
        )
        .run(evalId);
      const t = this.db
        .prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(status = 'complete'), 0) AS complete,
                  COALESCE(SUM(status = 'failed'), 0) AS failed
             FROM cells WHERE eval_id = ?`
        )
        .get(evalId);
      const status = t.failed > 0 ? "partial" : "complete";
      this.db.prepare(`UPDATE evaluations SET status = ? WHERE id = ?`).run(status, evalId);
      return { status, total: t.total, complete: t.complete, failed: t.failed };
    });
  }

  // Resume primitive (design §5). Keyed on the FULL identity (genome+suite+split+model+replicates) —
  // because v2 dropped skill-eval's per-cell model/replicate guard, a different-model cached eval must
  // NOT be reused. Returns:
  //   { evalId, status:'complete', pendingCells:[] }      → cache hit (reuse, score directly)
  //   { evalId, status:'running',  pendingCells:[...] }   → resume (re-run only the unfinished cells)
  //   { evalId, status:'partial',  pendingCells:[...] }   → resume (settled with failures — re-run them)
  //   null                                                → nothing to reuse/resume
  completeEvaluation({ genomeHash, suiteId = null, split = null, model, replicates, evalFingerprint = null }) {
    const find = (status) => {
      const fingerprintClause = evalFingerprint == null ? "" : " AND eval_fingerprint = ?";
      const params = [genomeHash, suiteId, split, model, replicates];
      if (evalFingerprint != null) params.push(evalFingerprint);
      params.push(status);
      return this.db
        .prepare(
          `SELECT id FROM evaluations
            WHERE genome_hash = ? AND suite_id IS ? AND split IS ? AND model = ? AND replicates = ?
              ${fingerprintClause} AND status = ?
            ORDER BY created_at DESC LIMIT 1`
        )
        .get(...params);
    };

    const complete = find("complete");
    if (complete) return { evalId: complete.id, status: "complete", pendingCells: [] };

    const resumable = find("running") ?? find("partial");
    if (resumable) {
      const pendingCells = this.db
        .prepare(`SELECT condition, task, replicate FROM cells WHERE eval_id = ? AND status <> 'complete'`)
        .all(resumable.id);
      const { status } = this.db.prepare(`SELECT status FROM evaluations WHERE id = ?`).get(resumable.id);
      return { evalId: resumable.id, status, pendingCells };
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
  // Delete a run + its attempts (the change history) + its solve-phase solutions (run-scoped rows;
  // their on-disk artifacts under data/solve/<runId>/ are left alone, like evals/). Evaluations /
  // cells / tests / genomes are shared across runs (content-addressed cache + genome store), so
  // they're deliberately NOT touched here.
  deleteRun(runId) {
    this.transaction(() => {
      this.db.prepare(`DELETE FROM attempts WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM solutions WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM test_runs WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM runs WHERE id = ?`).run(runId);
    });
  }
  latestRun() {
    return this.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT 1`).get() ?? null;
  }
  attemptsFor(runId) {
    return this.db.prepare(`SELECT * FROM attempts WHERE run_id = ? ORDER BY round, sequence`).all(runId);
  }
  allAttempts() {
    return this.db.prepare(`SELECT * FROM attempts ORDER BY run_id, round, sequence`).all();
  }
  allGenomes() {
    return this.db.prepare(`SELECT * FROM genomes ORDER BY created_at`).all();
  }
  revision() {
    return {
      dataVersion: this.db.prepare(`PRAGMA data_version`).get().data_version,
      totalChanges: this.db.prepare(`SELECT total_changes() AS n`).get().n,
    };
  }

  // The newest evaluation matching a (genome, model, replicates) — used by the dashboard to attach a
  // round's live cells to its attempt (which carries candidate_hash = genome_hash). split optional.
  // evalFingerprint (optional): restrict to rows of that exact cache contract — pass the run's recorded
  // suite fingerprint so a stale row (older contract / since-edited suite) the loop would NOT reuse is
  // never displayed as the run's result. undefined = unfiltered (legacy runs, suites with no record).
  evaluationFor({ genomeHash, model, replicates, suiteId = undefined, split = undefined, evalFingerprint = undefined }) {
    const clauses = ["genome_hash = ?", "model = ?", "replicates = ?"];
    const params = [genomeHash, model, replicates];
    if (suiteId !== undefined) { clauses.push("suite_id IS ?"); params.push(suiteId); }
    if (split !== undefined) { clauses.push("split IS ?"); params.push(split); }
    if (evalFingerprint !== undefined) { clauses.push("eval_fingerprint = ?"); params.push(evalFingerprint); }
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

  // Per-(task, test) mean scores over an evaluation's SKILL cells, averaged across replicates — the
  // briefing's failure evidence (which tasks lose points, and on which grader tests).
  testStatsFor(evalId) {
    return this.db
      .prepare(
        `SELECT task, name, AVG(score) AS mean_score, COUNT(*) AS n
           FROM tests WHERE eval_id = ? AND condition = 'skill'
          GROUP BY task, name ORDER BY task, name`
      )
      .all(evalId);
  }

  // ---- excerpts (worst-rollout transcript tails) ----------------------------

  // Persist a cell's transcript excerpt (pipeline §1: full-trajectory evidence). Captured at eval-end,
  // BEFORE the cell artifacts are pruned — the excerpt is the only piece of the transcript that
  // survives pruning, so the briefing can show HOW the worst rollout failed, not just that it did.
  saveExcerpt(evalId, cell, excerpt) {
    this.db
      .prepare(`INSERT OR REPLACE INTO excerpts (eval_id, condition, task, replicate, excerpt) VALUES (?, ?, ?, ?, ?)`)
      .run(evalId, cell.condition ?? "skill", cell.task, cell.replicate, excerpt);
  }

  excerptsFor(evalId, condition = "skill") {
    return this.db
      .prepare(`SELECT task, replicate, excerpt FROM excerpts WHERE eval_id = ? AND condition = ? ORDER BY task`)
      .all(evalId, condition);
  }

  // ---- solutions (solve-phase demonstrations) --------------------------------

  // One row per (run, task, solve attempt): the mutator model's own graded rollout on a train task.
  // `evidence` is the condensed thinking-preserving demonstration blob shown in the briefing;
  // `transcript_path` / `cell_dir` point at the RETAINED artifacts (data/solve/… is never pruned) the
  // mutator agent can Read on demand.
  saveSolution(runId, s) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO solutions
           (run_id, task, attempt, score, score_sum, total, cost, steps, status, best,
            evidence, transcript_path, cell_dir, tests_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      )
      .run(
        runId,
        s.task,
        s.attempt,
        s.score ?? null,
        s.scoreSum ?? null,
        s.total ?? null,
        s.cost ?? null,
        s.steps ?? null,
        s.status ?? null,
        s.evidence ?? null,
        s.transcriptPath ?? null,
        s.cellDir ?? null,
        s.tests ? JSON.stringify(s.tests) : null,
        nowIso()
      );
  }

  solutionsFor(runId) {
    return this.db.prepare(`SELECT * FROM solutions WHERE run_id = ? ORDER BY task, attempt`).all(runId);
  }

  // Re-derive the per-task `best` flags: the highest-scoring attempt wins, ties → the EARLIEST
  // attempt (a NULL score never beats a real one). Recomputed wholesale after every solve attempt.
  markBestSolutions(runId) {
    this.transaction(() => {
      this.db.prepare(`UPDATE solutions SET best = 0 WHERE run_id = ?`).run(runId);
      this.db
        .prepare(
          `UPDATE solutions SET best = 1
            WHERE run_id = ?
              AND attempt = (SELECT s2.attempt FROM solutions s2
                              WHERE s2.run_id = solutions.run_id AND s2.task = solutions.task
                              ORDER BY COALESCE(s2.score, -1) DESC, s2.attempt ASC LIMIT 1)`
        )
        .run(runId);
    });
  }

  // One row per task — the best attempt (markBestSolutions flags). The briefing's demonstration set.
  bestSolutions(runId) {
    return this.db.prepare(`SELECT * FROM solutions WHERE run_id = ? AND best = 1 ORDER BY task`).all(runId);
  }

  setSolveStatus(runId, status) {
    this.db.prepare(`UPDATE runs SET solve_status = ? WHERE id = ?`).run(status ?? null, runId);
  }

  // ---- single-worker lease -------------------------------------------------

  acquireLease(name, { owner, pid = null, runId = null, kind = null, ttlMs = WORK_LEASE_TTL_MS } = {}) {
    const now = Date.now();
    const cutoff = now - ttlMs;
    this.db.prepare(
      `INSERT INTO work_leases (name, owner, pid, run_id, kind, heartbeat_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         owner = excluded.owner, pid = excluded.pid, run_id = excluded.run_id,
         kind = excluded.kind, heartbeat_at = excluded.heartbeat_at
       WHERE work_leases.owner = excluded.owner OR work_leases.heartbeat_at < ?`
    ).run(name, owner, pid, runId, kind, now, cutoff);
    return this.db.prepare(`SELECT owner FROM work_leases WHERE name = ?`).get(name)?.owner === owner;
  }

  heartbeatLease(name, owner) {
    return this.db.prepare(`UPDATE work_leases SET heartbeat_at = ? WHERE name = ? AND owner = ?`).run(Date.now(), name, owner).changes > 0;
  }

  activeLease(name, ttlMs = WORK_LEASE_TTL_MS) {
    return this.db.prepare(`SELECT * FROM work_leases WHERE name = ? AND heartbeat_at >= ?`).get(name, Date.now() - ttlMs) ?? null;
  }

  releaseLease(name, owner) {
    this.db.prepare(`DELETE FROM work_leases WHERE name = ? AND owner = ?`).run(name, owner);
  }

  releaseLeaseForPid(name, pid) {
    this.db.prepare(`DELETE FROM work_leases WHERE name = ? AND pid = ?`).run(name, pid);
  }

  solveIdentity(runId) {
    return this.db.prepare(`SELECT solve_identity FROM runs WHERE id = ?`).get(runId)?.solve_identity ?? null;
  }

  setSolveIdentity(runId, identity) {
    this.db.prepare(`UPDATE runs SET solve_identity = ? WHERE id = ?`).run(identity ?? null, runId);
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
