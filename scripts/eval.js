// Driving skill-eval as a tool: evaluate ONE genome against ONE suite, end to end. This composes the
// exact pipeline skill-eval's run.js runs (prepare -> build -> test -> finalize -> reindex -> retain)
// from skill-eval's public functions — headless (no HTTP server, no summary). The caller owns
// recovery (reconcileAbandoned) and passes an already-withOverrides-applied eval cfg.

import fs from "node:fs";
import path from "node:path";
import { prepareSession, runBuilds, runTests, reindexSession, retainSession } from "./skill-eval.js";

// db: skill-eval's open Db. cfg: eval config (matrix narrowed to this run's model/replicates).
// skillDir: a genome dir. opts.suiteDir: the train/test suite. opts.parentHash: lineage/audit.
// Returns the session descriptor (session.id is the row key fitness reads).
export async function runEvalSession(
  db,
  cfg,
  skillDir,
  { suiteDir = null, parentHash = null, fullMatrix = false, baselineMaxAgeIso = null, keep = false } = {}
) {
  const session = prepareSession(db, cfg, skillDir, { suiteDir, parentHash, fullMatrix, baselineMaxAgeIso });
  try {
    const builds = await runBuilds(db, session, cfg);
    await runTests(db, session, cfg, builds);
    db.finalizeSession(session.id, "complete", new Date().toISOString());
    db.reconcileStaleCells(session.id);
    try {
      await reindexSession(db, session.sessionDir, session.id);
    } catch {
      /* reindex is a safety net; the DB already holds the settled cell rows */
    }
    if (!keep) retainSession(db, session);
    return session;
  } finally {
    // Drop the liveness marker: a finalized session is immune to reconcileAbandoned (status check);
    // a crashed one keeps status='running' so the next startup's reconcileAbandoned salvages it.
    try {
      fs.rmSync(path.join(session.sessionDir, ".pid"), { force: true });
    } catch {}
  }
}

// Resume primitive: the latest COMPLETE session that evaluated this exact genome against this exact
// suite/split, or null. Built on skill-eval's pristine listSessions() reader (newest-first), so we
// add nothing to skill-eval's Db. A content-addressed genome makes a hit a hard "already evaluated".
export function completeSessionFor(db, skillHash, suiteId = null, split = null) {
  const norm = (v) => (v == null ? null : v);
  return (
    db.listSessions().find(
      (s) =>
        s.skill_hash === skillHash &&
        s.status === "complete" &&
        norm(s.suite_id) === norm(suiteId) &&
        norm(s.split) === norm(split)
    ) ?? null
  );
}
