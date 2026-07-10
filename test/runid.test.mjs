// deriveRunId back-compat: the run identity determines resume-vs-fork, so its hashing rules must
// stay stable — model-set order-independent, nonce folded in ONLY when present.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { deriveRunId } from "../scripts/loop.js";

const base = {
  suite: "clean-train",
  holdout: "clean-test",
  models: ["claude-haiku-4-5-20251001"],
  replicates: 5,
  weights: { wCost: 0.1, wSteps: 0.02 },
  seedHash: "abc123",
};

test("identical identity gives an identical id (resume)", () => {
  assert.equal(deriveRunId({ ...base }), deriveRunId({ ...base }));
});

test("the model SET is order-independent", () => {
  assert.equal(
    deriveRunId({ ...base, models: ["a", "b"] }),
    deriveRunId({ ...base, models: ["b", "a"] })
  );
});

test("a nonce forks a fresh id; absent nonce leaves legacy ids unchanged", () => {
  const legacy = deriveRunId({ ...base });
  assert.equal(deriveRunId({ ...base, nonce: undefined }), legacy);
  assert.equal(deriveRunId({ ...base, nonce: null }), legacy);
  assert.notEqual(deriveRunId({ ...base, nonce: "x1" }), legacy);
  assert.notEqual(deriveRunId({ ...base, nonce: "x1" }), deriveRunId({ ...base, nonce: "x2" }));
});

test("a val suite forks a fresh id; absent val leaves legacy (no-val) ids unchanged", () => {
  const legacy = deriveRunId({ ...base });
  assert.equal(deriveRunId({ ...base, val: undefined }), legacy);
  assert.equal(deriveRunId({ ...base, val: null }), legacy);
  assert.notEqual(deriveRunId({ ...base, val: "clean-val" }), legacy);
  assert.notEqual(deriveRunId({ ...base, val: "clean-val" }), deriveRunId({ ...base, val: "clean-val-2" }));
});

test("any identity field change forks the id", () => {
  const legacy = deriveRunId({ ...base });
  assert.notEqual(deriveRunId({ ...base, holdout: null }), legacy);
  assert.notEqual(deriveRunId({ ...base, val: "clean-val" }), legacy);
  assert.notEqual(deriveRunId({ ...base, replicates: 3 }), legacy);
  assert.notEqual(deriveRunId({ ...base, weights: { wCost: 0.2, wSteps: 0.02 } }), legacy);
  assert.notEqual(deriveRunId({ ...base, seedHash: "def456" }), legacy);
});

// Golden encoding: pins the byte-level identity string (field order/names, model sorting, JSON
// stringification) that the id hashes. A change to that SHAPE would silently orphan every existing
// run — it fails loudly here instead.
test("golden id matches the canonical identity encoding", () => {
  const canonical =
    '{"suite":"clean-train","holdout":"clean-test","models":["claude-haiku-4-5-20251001"],' +
    '"replicates":5,"weights":{"wCost":0.1,"wSteps":0.02},"seedHash":"abc123"}';
  const expected = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  assert.equal(deriveRunId({ ...base }), expected);
});
