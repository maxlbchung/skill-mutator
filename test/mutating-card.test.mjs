// The row-first 'mutating' card: the loop opens a round's attempt row (candidate_hash NULL, note
// 'mutating') the moment the mutator starts, so the dashboard always shows work in progress. Every
// live path REPLACEs it when the mutate ends; a crash leaves it for clearStaleMutating. These are
// the invariants that keep the placeholder from leaking anywhere it could do harm: the mutator's
// briefing (it would read as a summaryless REJECTED round), resume round-counting, and the lineage
// tree (it would render as a failure leaf — covered in lineage.test.mjs's module, guarded here via
// buildTreeModel directly).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SKILL_EVAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mutating-card-test-"));

const { renderForAgent } = await import("../scripts/loop.js");
const { openDb } = await import("../scripts/db.js");
const { DB_PATH } = await import("../scripts/config.js");
const { buildTreeModel } = await import("../scripts/webpages/pages/lineage.js");

test("the briefing never shows a 'mutating' placeholder as a rejected round", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, summary: "seed" },
    { round: 1, sequence: 0, candidate_hash: "aaa", parent_hash: "seed", accepted: 0, summary: "a real reject", note: "validation Δcomposite -0.1" },
    { round: 2, sequence: 0, candidate_hash: null, parent_hash: "aaa", accepted: null, note: "mutating" }, // in progress
  ];
  const text = renderForAgent(attempts, null, {}, ["m1"]);
  assert.ok(text.includes("round 1 — REJECTED"), "real rejects stay in the history");
  assert.ok(!text.includes("round 2"), "the in-progress placeholder is not history");
  assert.ok(!text.includes("mutating"), "the placeholder note never leaks into the briefing");
});

test("placeholder lifecycle: REPLACE morphs it into the real attempt; clearStaleMutating removes only ghosts", () => {
  const db = openDb(DB_PATH);
  db.startRun({ id: "r1", status: "running" });
  // Round 1 opens as mutating, then the real attempt REPLACEs it (same PK) — one row, real data.
  db.recordAttempt({ runId: "r1", round: 1, sequence: 0, candidateHash: null, parentHash: "seed", accepted: null, note: "mutating" });
  db.recordAttempt({ runId: "r1", round: 1, sequence: 0, candidateHash: "aaa", parentHash: "seed", summary: "real change" });
  // Round 2 crashed mid-mutate (placeholder survives); round 3 is a REAL mutate failure (must stay).
  db.recordAttempt({ runId: "r1", round: 2, sequence: 0, candidateHash: null, parentHash: "aaa", accepted: null, note: "mutating" });
  db.recordAttempt({ runId: "r1", round: 3, sequence: 0, candidateHash: null, parentHash: "aaa", accepted: false, note: "mutate failed: timed out" });

  assert.equal(db.attemptsFor("r1").length, 3, "replace merged round 1 into one row");
  db.clearStaleMutating("r1");
  const left = db.attemptsFor("r1");
  assert.deepEqual(left.map((a) => a.round), [1, 3], "ghost removed; real row and real failure kept");
  assert.equal(left[0].candidate_hash, "aaa");
  assert.equal(left[0].note, null, "the real attempt does not inherit the placeholder note");
  db.close();
});

test("lineage: a 'mutating' placeholder is neither a genome node nor a failure leaf", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: null, parent_hash: "seed", accepted: null, note: "mutating" },
    { round: 2, sequence: 0, candidate_hash: null, parent_hash: "seed", accepted: 0, note: "mutate failed: x" },
  ];
  const m = buildTreeModel(attempts, null);
  const ids = [...m.byId.keys()];
  assert.ok(ids.includes("seed"));
  assert.ok(ids.includes("fail-2-0"), "real mutate failures still render as dead leaves");
  assert.equal(ids.length, 2, "the in-progress placeholder adds no node");
});
