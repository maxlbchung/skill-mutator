// Guards the two run-position rules (scripts/champion.js). championAttempt = the skill to ship/test:
// the LATEST pool snapshot's leader on population runs ("accepted" there only means admitted to the
// pool — observed real bug: the last-admitted child was crowned, the pool's WORST of 8), else the kept
// attempt with the best validation composite. incumbentAttempt = where the search stands: the same pool
// leader, else the LAST kept attempt. Rows recorded before val_composite existed fall back to last-kept.
// The lineage SPA mirrors championAttempt; test/lineage.test.mjs checks the two agree.
import test from "node:test";
import assert from "node:assert/strict";
import { championAttempt, championLineage, incumbentAttempt } from "../scripts/champion.js";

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

test("rows without val_composite (older runs): champion = last accepted, hash-bearing attempt", () => {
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

// The gate keeps statistical ties, so the last kept skill can sit below an earlier one.
const drift = [
  { round: 0, sequence: 0, candidate_hash: "s", accepted: 1, val_composite: 0.5 },
  { round: 1, sequence: 0, candidate_hash: "win", accepted: 1, val_composite: 0.7 },
  { round: 2, sequence: 0, candidate_hash: "tie", accepted: 1, val_composite: 0.69 },
  { round: 3, sequence: 0, candidate_hash: "lost", accepted: 0, val_composite: 0.9 }, // rejected: never champion
  { round: 4, sequence: 0, candidate_hash: "tie2", accepted: 1, val_composite: 0.68 },
];

test("champion = best validation composite among kept; incumbent = last kept", () => {
  assert.equal(championAttempt(drift).candidate_hash, "win");
  assert.equal(incumbentAttempt(drift).candidate_hash, "tie2");
});

test("the seed stays champion when nothing kept beats it; an equal later score doesn't take the title", () => {
  const rows = [drift[0], { round: 1, sequence: 0, candidate_hash: "tie", accepted: 1, val_composite: 0.49 }, { round: 2, sequence: 0, candidate_hash: "same", accepted: 1, val_composite: 0.5 }];
  assert.equal(championAttempt(rows).candidate_hash, "s");
  assert.equal(incumbentAttempt(rows).candidate_hash, "same");
});

test("a half-populated val_composite column is not ranked", () => {
  const rows = drift.map((a) => (a.round === 2 ? { ...a, val_composite: null } : a));
  assert.equal(championAttempt(rows).candidate_hash, "tie2");
});

test("population: incumbent and champion are both the pool leader", () => {
  const rows = [
    { round: 0, sequence: 0, candidate_hash: "seed", accepted: 1, val_composite: 0.5 },
    { round: 1, sequence: 0, candidate_hash: "lead", accepted: 1, val_composite: 0.9, pool_snapshot: snap([["lead", 0.9], ["seed", 0.5]]) },
    { round: 2, sequence: 0, candidate_hash: "runt", accepted: 1, val_composite: 0.6, pool_snapshot: snap([["lead", 0.9], ["runt", 0.6]]) },
  ];
  assert.equal(championAttempt(rows).candidate_hash, "lead");
  assert.equal(incumbentAttempt(rows).candidate_hash, "lead");
});

test("lineage steps only where a new best was kept: kept ties are not test subjects", () => {
  const rows = [...drift, { round: 5, sequence: 0, candidate_hash: "best", accepted: 1, val_composite: 0.75 }];
  assert.deepEqual(championLineage(rows).map((a) => a.candidate_hash), ["s", "win", "best"]);
});

// championLineage — the test runner's per-round subjects: championAttempt replayed over round
// prefixes, deduped by genome. Rejected rounds introduce no new entry (the test curve steps only
// where the champion changed).
test("lineage (greedy): seed + each kept round, rejected rounds add nothing", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "s", accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "g1", accepted: 1 },
    { round: 2, sequence: 0, candidate_hash: "g2", accepted: 0 }, // rejected — never champion
    { round: 3, sequence: 0, candidate_hash: "g3", accepted: 1 },
  ];
  assert.deepEqual(championLineage(attempts).map((a) => [a.round, a.candidate_hash]),
    [[0, "s"], [1, "g1"], [3, "g3"]]);
});

test("lineage (population): steps only where the pool LEADER changed, not per admitted child", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", accepted: 1, composite: 0.5 },
    { round: 1, sequence: 0, candidate_hash: "lead", accepted: 1, composite: 0.9,
      pool_snapshot: snap([["lead", 0.9], ["seed", 0.5]]) },
    // round 2's child is admitted but NOT the leader — no lineage step
    { round: 2, sequence: 0, candidate_hash: "runt", accepted: 1, composite: 0.6,
      pool_snapshot: snap([["lead", 0.9], ["seed", 0.5], ["runt", 0.6]]) },
    { round: 3, sequence: 0, candidate_hash: "best", accepted: 1, composite: 0.95,
      pool_snapshot: snap([["best", 0.95], ["lead", 0.9], ["runt", 0.6]]) },
  ];
  assert.deepEqual(championLineage(attempts).map((a) => a.candidate_hash), ["seed", "lead", "best"]);
});

test("lineage: a leader that regains the title after a cull is not listed twice", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", accepted: 1, composite: 0.5 },
    { round: 1, sequence: 0, candidate_hash: "a", accepted: 1, composite: 0.9,
      pool_snapshot: snap([["a", 0.9], ["seed", 0.5]]) },
    { round: 2, sequence: 0, candidate_hash: "b", accepted: 1, composite: 0.95,
      pool_snapshot: snap([["b", 0.95], ["a", 0.9]]) },
    // b culled — a leads again; its evaluation is content-addressed, nothing new to measure
    { round: 3, sequence: 0, candidate_hash: "c", accepted: 1, composite: 0.6,
      pool_snapshot: snap([["a", 0.9], ["c", 0.6]]) },
  ];
  assert.deepEqual(championLineage(attempts).map((a) => a.candidate_hash), ["seed", "a", "b"]);
});

test("lineage: no accepted attempts → empty", () => {
  assert.deepEqual(championLineage([{ round: 0, candidate_hash: null, accepted: 0 }]), []);
  assert.deepEqual(championLineage([]), []);
});
