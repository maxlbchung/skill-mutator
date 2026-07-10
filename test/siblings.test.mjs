// Guards the sibling-grouping that fixes the "timeline card clobbers to the last sibling, detail keeps
// the first" contradiction on population/branching rounds. See scripts/webpages/lib/siblings.js.
import test from "node:test";
import assert from "node:assert/strict";
import { groupRounds, representative } from "../scripts/webpages/lib/siblings.js";

// A population round like the one that triggered the report: c0 kept, c1 timed out (no score).
const round6 = [
  { round: 6, sequence: 0, candidate_hash: "c0hash", accepted: true, composite: 0.12, summary: "dedup rewrite" },
  { round: 6, sequence: 1, candidate_hash: null, accepted: false, composite: null, note: "mutate failed: mutate timed out" },
];

test("groupRounds clusters same-round siblings instead of collapsing them", () => {
  const groups = groupRounds([round6[1], round6[0]]); // deliberately out of order
  assert.equal(groups.length, 1);
  assert.equal(groups[0].round, 6);
  assert.equal(groups[0].siblings.length, 2, "both siblings survive — no clobber");
  assert.deepEqual(groups[0].siblings.map((s) => s.sequence), [0, 1], "sorted by sequence");
});

test("groupRounds sorts rounds ascending and keeps greedy (single-sibling) rounds intact", () => {
  const groups = groupRounds([
    { round: 2, sequence: 0, accepted: true, composite: 0.2 },
    { round: 0, sequence: 0, accepted: true, composite: 0.1 },
    ...round6,
  ]);
  assert.deepEqual(groups.map((g) => g.round), [0, 2, 6]);
  assert.equal(groups[0].siblings.length, 1);
  assert.equal(groups.find((g) => g.round === 6).siblings.length, 2);
});

test("representative prefers the KEPT sibling — card and detail agree on c0, not the timed-out c1", () => {
  assert.equal(representative(round6).candidate_hash, "c0hash");
  assert.equal(representative(round6).accepted, true);
});

test("representative falls back to the best-composite sibling when none was kept", () => {
  const sibs = [
    { round: 3, sequence: 0, accepted: false, composite: 0.05 },
    { round: 3, sequence: 1, accepted: false, composite: 0.09 },
  ];
  assert.equal(representative(sibs).sequence, 1);
});

test("representative falls back to the last sibling when the whole round failed to score", () => {
  const sibs = [
    { round: 4, sequence: 0, accepted: false, composite: null, note: "mutate timed out" },
    { round: 4, sequence: 1, accepted: false, composite: null, note: "broken reference" },
  ];
  assert.equal(representative(sibs).sequence, 1);
});

test("representative is null-safe on an empty round", () => {
  assert.equal(representative([]), null);
  assert.equal(representative(undefined), null);
});
