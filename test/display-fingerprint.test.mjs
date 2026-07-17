import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb } from "../scripts/db.js";

// The "prefilled values that were never going to be used" bug: the dashboard's evaluationFor matched
// evals by (genome, suite, model, replicates) only, so a leftover row from an OLDER cache contract
// rendered on a round card even though the loop's completeEvaluation (which also matches
// eval_fingerprint) was about to reject it and re-measure. Display lookups now pass the run's recorded
// fingerprint; rows of a foreign contract must never surface, and legacy behavior (no fingerprint
// recorded) must stay byte-identical.
test("evaluationFor filters by the recorded cache contract", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-display-fp-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    const common = { genomeHash: "g", suiteId: "train", split: "train", model: "m", replicates: 1 };
    const settle = (evalId) => {
      db.ingestCellTests(evalId, { condition: "skill", task: "t", replicate: 0 }, { scoreSum: 1, total: 1, tests: [{ name: "ok", score: 1 }] });
      db.finishEvaluation(evalId);
    };
    const setCreated = (evalId, iso) => db.db.prepare(`UPDATE evaluations SET created_at = ? WHERE id = ?`).run(iso, evalId);

    // A legacy (pre-contract) complete eval: fingerprint NULL.
    const legacy = db.insertEvaluation({ ...common, tasks: ["t"] });
    settle(legacy);
    setCreated(legacy, "2026-01-01T00:00:00.000Z");

    // Unfiltered (legacy runs — no fingerprint recorded): unchanged behavior, the row renders.
    assert.equal(db.evaluationFor({ genomeHash: "g", model: "m", replicates: 1, suiteId: "train" }).id, legacy);
    // Filtered by the run's contract: the stale row must NOT surface (this is the bug).
    assert.equal(db.evaluationFor({ genomeHash: "g", model: "m", replicates: 1, suiteId: "train", evalFingerprint: "fp-new" }), null);

    // The loop re-measures under the new contract → its row surfaces, filtered and unfiltered (newest).
    const fresh = db.insertEvaluation({ ...common, evalFingerprint: "fp-new", tasks: ["t"] });
    settle(fresh);
    setCreated(fresh, "2026-01-02T00:00:00.000Z");
    assert.equal(db.evaluationFor({ genomeHash: "g", model: "m", replicates: 1, suiteId: "train", evalFingerprint: "fp-new" }).id, fresh);
    assert.equal(db.evaluationFor({ genomeHash: "g", model: "m", replicates: 1, suiteId: "train" }).id, fresh);

    // A NEWER row of a foreign contract (another run's knobs / an edited suite) must not shadow it.
    const foreign = db.insertEvaluation({ ...common, evalFingerprint: "fp-other", tasks: ["t"] });
    settle(foreign);
    setCreated(foreign, "2026-01-03T00:00:00.000Z");
    assert.equal(db.evaluationFor({ genomeHash: "g", model: "m", replicates: 1, suiteId: "train", evalFingerprint: "fp-new" }).id, fresh);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("run row stores suite fingerprints at start and refreshes them on resume", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-run-fp-"));
  const db = openDb(path.join(dir, "mutator.db"));
  try {
    db.startRun({
      id: "r1", suite: "train", val: "val", models: ["m"], replicates: 1, seedHash: "g",
      status: "running", suiteFingerprints: { train: "fp-t", val: "fp-v" },
    });
    assert.deepEqual(JSON.parse(db.runById("r1").suite_fingerprints), { train: "fp-t", val: "fp-v" });

    // Resume refresh: the map must mirror what the CURRENT process evaluates under.
    db.setRunSuiteFingerprints("r1", { train: "fp-t2", val: "fp-v2" });
    assert.deepEqual(JSON.parse(db.runById("r1").suite_fingerprints), { train: "fp-t2", val: "fp-v2" });

    // Defensive: an empty map clears the record (display falls back to unfiltered).
    db.setRunSuiteFingerprints("r1", {});
    assert.equal(db.runById("r1").suite_fingerprints, null);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
