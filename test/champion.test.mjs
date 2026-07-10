// Guards the champion rule (scripts/champion.js): on pool runs (population) "accepted" only means
// admitted to the pool, so the champion is the LATEST snapshot's best-composite member — observed
// real bug: the dashboard/test-run crowned the last-admitted child, which was the pool's WORST of 8.
// Without snapshots (greedy/branching), the last accepted, hash-bearing attempt is the incumbent.
// The lineage SPA mirrors this rule (lastChampion), covered in test/lineage.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { championAttempt } from "../scripts/champion.js";

const snap = (arr) => JSON.stringify(arr.map(([hash, composite]) => ({ hash, composite })));

test("population: champion = the latest pool snapshot's leader, not the last-accepted attempt", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, composite: 0.5, eval: 0.5 },
    { round: 1, sequence: 0, candidate_hash: "lead", parent_hash: "seed", accepted: 1, composite: 0.9, eval: 0.9,
      pool_snapshot: snap([["lead", 0.9], ["seed", 0.5]]) },
    // round 2's child squeaks into the pool at rank 3 — accepted, but NOT the winner
    { round: 2, sequence: 0, candidate_hash: "runt", parent_hash: "lead", accepted: 1, composite: 0.6, eval: 0.6,
      pool_snapshot: snap([["lead", 0.9], ["seed", 0.5], ["runt", 0.6]]) },
  ];
  const champ = championAttempt(attempts);
  assert.equal(champ.candidate_hash, "lead");
  assert.equal(champ.round, 1, "…resolved to the leader's BIRTH attempt (round + train scores)");
});

test("greedy/branching (no snapshots): champion = last accepted, hash-bearing attempt", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "s", accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "g1", accepted: 1 },
    { round: 2, sequence: 0, candidate_hash: null, accepted: 0, note: "mutate failed" },
    { round: 3, sequence: 0, candidate_hash: "g3", accepted: 0 }, // rejected — not the champion
  ];
  assert.equal(championAttempt(attempts).candidate_hash, "g1");
});

test("a malformed latest snapshot falls back to the last-accepted rule instead of throwing", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "s", accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "a", accepted: 1, pool_snapshot: "{not json" },
  ];
  assert.equal(championAttempt(attempts).candidate_hash, "a");
});

test("a snapshot leader with no attempt row (defensive) falls back to last accepted", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "s", accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "a", accepted: 1, pool_snapshot: snap([["ghost", 0.9]]) },
  ];
  assert.equal(championAttempt(attempts).candidate_hash, "a");
});

test("no accepted attempt and no snapshot → null (no champion yet)", () => {
  assert.equal(championAttempt([{ round: 0, candidate_hash: null, accepted: 0 }]), null);
  assert.equal(championAttempt([]), null);
});
