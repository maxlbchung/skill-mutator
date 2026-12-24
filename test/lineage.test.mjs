// Guards the lineage graph models. Population: each column is the pool at a generation (from
// pool_snapshot), a surviving genome keeps a stable lane (horizontal survival edge), and a new pool
// member links back to its parent (solid) + crossover parents (dashed). Greedy/branching: a parent→child
// TREE of every attempt with the champion's ancestor chain marked (the violet path to the winner).
// See scripts/webpages/pages/lineage.js.
import test from "node:test";
import assert from "node:assert/strict";
import { championAttempt } from "../scripts/champion.js";
import { attemptLabel } from "../scripts/strategies/gate.js";
import { verdict } from "../scripts/webpages/lib/components.js";
import { buildPopulationModel, buildTreeModel, buildAsciiRows, parseRefs } from "../scripts/webpages/pages/lineage.js";

const snap = (arr) => JSON.stringify(arr.map(([hash, composite]) => ({ hash, composite })));

// A population run: pool grows to 3; gen 2 evicts seed & a, keeps b, adds c and (crossover) d.
const pop = [
  { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, composite: 0.0 },
  { round: 1, sequence: 0, candidate_hash: "a", parent_hash: "seed", accepted: 1, composite: 0.1 },
  { round: 1, sequence: 1, candidate_hash: "b", parent_hash: "seed", accepted: 1, composite: 0.2, pool_snapshot: snap([["b", 0.2], ["a", 0.1], ["seed", 0.0]]) },
  { round: 2, sequence: 0, candidate_hash: "c", parent_hash: "b", accepted: 1, composite: 0.3 },
  { round: 2, sequence: 1, candidate_hash: "d", parent_hash: "b", ref_hashes: '["a"]', accepted: 1, composite: 0.25, pool_snapshot: snap([["c", 0.3], ["d", 0.25], ["b", 0.2]]) },
];

test("parseRefs tolerates JSON strings, arrays, and null", () => {
  assert.deepEqual(parseRefs('["a","b"]'), ["a", "b"]);
  assert.deepEqual(parseRefs(["a"]), ["a"]);
  assert.deepEqual(parseRefs(null), []);
  assert.deepEqual(parseRefs("nope"), []);
});

test("each column is the POOL at that generation, taken from pool_snapshot", () => {
  const m = buildPopulationModel(pop, null);
  assert.equal(m.columns.length, 3);
  assert.deepEqual(m.columns.map((c) => c.cells.map((x) => x.hash)), [["seed"], ["b", "a", "seed"], ["c", "d", "b"]]);
});

test("a surviving genome keeps a STABLE lane → horizontal survival edge", () => {
  const m = buildPopulationModel(pop, null);
  const laneAt = (hash, gen) => m.columns[gen].cells.find((c) => c.hash === hash)?.lane;
  assert.equal(laneAt("seed", 0), laneAt("seed", 1), "seed keeps its lane while alive");
  assert.equal(laneAt("b", 1), laneAt("b", 2), "b keeps its lane across the eviction of others");
  const survive = m.edges.filter((e) => e.kind === "survive");
  assert.ok(survive.some((e) => e.y1 === e.y2), "survival edges are horizontal");
  assert.equal(survive.length, 2, "seed(0→1) and b(1→2) survive");
});

test("new pool members link back to parent (solid) and crossover parent (dashed)", () => {
  const m = buildPopulationModel(pop, null);
  const parent = m.edges.filter((e) => e.kind === "parent");
  const merge = m.edges.filter((e) => e.kind === "merge");
  assert.equal(parent.length, 4, "a,b from seed; c,d from b");
  assert.equal(merge.length, 1, "d ⋈ a (its second parent)");
});

test("a merge parent EVICTED generations ago still connects to its child (edge from its last cell)", () => {
  const evicted = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, composite: 0.0 },
    // gen 1: seed is evicted from the pool
    { round: 1, sequence: 0, candidate_hash: "a", parent_hash: "seed", accepted: 1, composite: 0.1 },
    { round: 1, sequence: 1, candidate_hash: "b", parent_hash: "seed", accepted: 1, composite: 0.2, pool_snapshot: snap([["b", 0.2], ["a", 0.1]]) },
    // gen 2: d merges b with the long-gone seed
    { round: 2, sequence: 0, candidate_hash: "d", parent_hash: "b", ref_hashes: '["seed"]', accepted: 1, composite: 0.3, pool_snapshot: snap([["d", 0.3], ["b", 0.2]]) },
  ];
  const m = buildPopulationModel(evicted, null);
  const merge = m.edges.filter((e) => e.kind === "merge");
  assert.equal(merge.length, 1, "the dashed edge is drawn even though seed left the pool at gen 1");
  const seedPos = m.cellPos.get("seed@0");
  assert.equal(merge[0].x1, seedPos.x + 158, "…and it starts at seed's LAST pool cell (gen 0), spanning two columns");
});

test("entrants are flagged; the seed and champion are marked", () => {
  const m = buildPopulationModel(pop, null);
  const g2 = m.columns[2].cells;
  assert.ok(g2.find((c) => c.hash === "c").isNew, "c is new in gen 2");
  assert.ok(!g2.find((c) => c.hash === "b").isNew, "b survived, not new");
  assert.ok(g2.find((c) => c.hash === "d").isCrossover, "d entered via crossover");
  assert.equal(m.champion, "c", "champion = the FINAL POOL's leader, not the last-admitted child (d)");
});

test("a population run with a MISSING snapshot (the round-6 bug) carries the pool forward", () => {
  const gap = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, composite: 0.0 },
    { round: 1, sequence: 0, candidate_hash: "a", parent_hash: "seed", accepted: 1, composite: 0.1 },
    { round: 1, sequence: 1, candidate_hash: "b", parent_hash: "seed", accepted: 1, composite: 0.2, pool_snapshot: snap([["b", 0.2], ["a", 0.1], ["seed", 0.0]]) },
    // round 2: an accepted child but NO pool_snapshot (last sibling failed → snapshot dropped)
    { round: 2, sequence: 0, candidate_hash: "c", parent_hash: "b", accepted: 1, composite: 0.3 },
    { round: 2, sequence: 1, candidate_hash: null, parent_hash: "b", accepted: 0, note: "mutate failed: timed out" },
  ];
  const m = buildPopulationModel(gap, null);
  assert.deepEqual(m.columns.map((c) => c.cells.map((x) => x.hash)), [["seed"], ["b", "a", "seed"], ["b", "a", "seed"]],
    "gen 2 reuses gen 1's pool rather than collapsing or crashing");
});

// ── ASCII tree rows: trunk = champion's ancestor chain at column 0; everything else branches off
// its actual parent; depth grows only at branch points. ─────────────────────────────────────────
test("ascii rows: champion chain is the trunk, other candidates branch under their parent", () => {
  const rows = buildAsciiRows(pop, "d"); // spine: seed → b → d
  assert.deepEqual(rows.map((r) => r.attempt.candidate_hash), ["seed", "a", "b", "c", "d"], "branches sit under their parent, trunk in between");
  assert.deepEqual(rows.map((r) => r.prefix), ["●", "│ └─", "●", "│ └─", "●"], "trunk ● at column 0, branch rows carry the passing │");
  assert.equal(rows.length, pop.length, "every attempt appears exactly once");
});

test("ascii rows: a greedy chain is a straight trunk — no indentation growth", () => {
  const greedy = [
    { round: 0, sequence: 0, candidate_hash: "s", parent_hash: null, accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "g1", parent_hash: "s", accepted: 1 },
    { round: 2, sequence: 0, candidate_hash: "g2", parent_hash: "g1", accepted: 1 },
  ];
  assert.deepEqual(buildAsciiRows(greedy, "g2").map((r) => r.prefix), ["●", "●", "●"]);
});

test("ascii rows: a failed attempt hangs off the incumbent it mutated from", () => {
  const gap = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "b", parent_hash: "seed", accepted: 1 },
    { round: 2, sequence: 0, candidate_hash: "c", parent_hash: "b", accepted: 1 },
    { round: 2, sequence: 1, candidate_hash: null, parent_hash: "b", accepted: 0, note: "mutate failed: timed out" },
  ];
  const rows = buildAsciiRows(gap, "c");
  const fail = rows.find((r) => !r.attempt.candidate_hash);
  assert.equal(fail.prefix, "│ └─", "the failure branches off b while the trunk passes through");
  assert.equal(rows[rows.indexOf(fail) - 1].attempt.candidate_hash, "b", "…and renders directly under its parent");
  assert.equal(rows.at(-1).attempt.candidate_hash, "c", "the trunk resumes after the branch");
});

test("ascii rows: branch subtrees nest one 2-char unit per level; unknown parents root their own tree", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "a", parent_hash: "seed", accepted: 1 }, // evicted lineage…
    { round: 2, sequence: 0, candidate_hash: "e", parent_hash: "a", accepted: 1 },    // …with its own child
    { round: 1, sequence: 1, candidate_hash: "b", parent_hash: "seed", accepted: 1 },
    { round: 3, sequence: 0, candidate_hash: "z", parent_hash: "ghost", accepted: 0 }, // parent never seen
  ];
  const rows = buildAsciiRows(attempts, "b"); // spine: seed → b
  const pfx = Object.fromEntries(rows.map((r) => [r.attempt.candidate_hash, r.prefix]));
  assert.equal(pfx.a, "│ └─", "a is the last branch off seed");
  assert.equal(pfx.e, "│   └─", "e nests exactly one unit deeper than a");
  assert.equal(pfx.z, "●", "an unknown-parent attempt becomes its own root, not a crash");
  assert.equal(rows.length, attempts.length, "every attempt appears exactly once");
});

test("greedy/branching (no pool_snapshot) degrades to a lone-incumbent trunk", () => {
  const greedy = [
    { round: 0, sequence: 0, candidate_hash: "s", parent_hash: null, accepted: 1, composite: 0 },
    { round: 1, sequence: 0, candidate_hash: "g1", parent_hash: "s", accepted: 1, composite: 0.1 },
    { round: 2, sequence: 0, candidate_hash: "g2", parent_hash: "g1", accepted: 1, composite: 0.2 },
  ];
  const m = buildPopulationModel(greedy, null);
  assert.deepEqual(m.columns.map((c) => c.cells.length), [1, 1, 1], "pool of one each generation");
  assert.ok(m.edges.every((e) => e.kind === "parent"), "a straight parent trunk");
  assert.equal(m.champion, "g2");
});

// ── tree model (greedy/branching graph): every attempt is a node under its actual parent; the winner's
// ancestor chain (onPath) is the violet path, rejects/failures hang off the incumbent as grey leaves. ──
const greedyTree = [
  { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, composite: 0.0 },
  { round: 1, sequence: 0, candidate_hash: "k1", parent_hash: "seed", accepted: 1, composite: 0.1 },
  { round: 2, sequence: 0, candidate_hash: "r2", parent_hash: "k1", accepted: 0, composite: 0.05 }, // rejected candidate
  { round: 3, sequence: 0, candidate_hash: null, parent_hash: "k1", accepted: 0, note: "mutate failed: timed out" },
  { round: 4, sequence: 0, candidate_hash: "k4", parent_hash: "k1", accepted: 1, composite: 0.2 },
];

test("tree model: rejects and failures are nodes under the incumbent they mutated from", () => {
  const m = buildTreeModel(greedyTree, null);
  assert.deepEqual(m.children.get("k1"), ["r2", "fail-3-0", "k4"], "reject, failure and kept child all hang off k1, round order");
  assert.deepEqual(m.roots, ["seed"], "the seed roots the tree");
  assert.equal(m.seedHash, "seed");
  assert.ok(m.byId.get("fail-3-0").fail, "a hashless attempt becomes a fail leaf");
});

test("tree model: the champion's ancestor chain is the path to the winner", () => {
  const m = buildTreeModel(greedyTree, null);
  assert.equal(m.champion, "k4", "no val_composite recorded: last accepted genome wins");
  assert.deepEqual([...m.onPath].sort(), ["k1", "k4", "seed"], "onPath = winner + its ancestors");
  assert.ok(!m.onPath.has("r2"), "a rejected candidate is not on the winner's path");
});

test("tree model: the baseline is a standalone FIRST root, never the seed's parent", () => {
  const m = buildTreeModel(greedyTree, { control_eval: 0.5 });
  assert.deepEqual(m.roots, ["__baseline__", "seed"]);
  assert.ok(!m.children.has("__baseline__"), "no children under the baseline");
  assert.ok(m.hasBaseline);
});

test("tree model: a multi-parent child yields a dashed donor edge (merge), primary parent excluded", () => {
  const branching = [
    { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1 },
    { round: 1, sequence: 0, candidate_hash: "a", parent_hash: "seed", accepted: 0 },
    { round: 1, sequence: 1, candidate_hash: "b", parent_hash: "seed", accepted: 1 },
    { round: 2, sequence: 0, candidate_hash: "x", parent_hash: "b", ref_hashes: '["a","b"]', accepted: 1 },
  ];
  const m = buildTreeModel(branching, null);
  assert.deepEqual(m.merges, [{ from: "a", to: "x" }], "one donor edge from a; the primary parent b is not doubled");
});

test("tree model: with validation composites the champion is the BEST kept genome, not the last", () => {
  const val = { seed: 0.5, k1: 0.7, r2: 0.9, k4: 0.69 }; // k4 is a kept tie just below k1; r2 was rejected
  const rows = greedyTree.map((a) => ({ ...a, val_composite: val[a.candidate_hash] ?? null }));
  const m = buildTreeModel(rows, null);
  assert.equal(m.champion, "k1");
  assert.deepEqual([...m.onPath].sort(), ["k1", "seed"], "the kept tie after the champion is off the winner's path");
});

test("the page's champion rule agrees with scripts/champion.js on every shape", () => {
  const drift = greedyTree.map((a, i) => ({ ...a, val_composite: a.candidate_hash ? [0.5, 0.7, 0.9, null, 0.69][i] : null }));
  for (const rows of [greedyTree, drift, drift.slice(0, 3), greedyTree.slice(0, 1)]) {
    const expected = championAttempt(rows).candidate_hash;
    assert.equal(buildTreeModel(rows, null).champion, expected);
    assert.equal(buildPopulationModel(rows, null).champion, expected);
  }
});

test("the badge shows the gate's verdict and agrees with attemptLabel; rows without one keep kept/reject", () => {
  const row = (accepted, note) => ({ round: 2, accepted, note });
  const badge = (accepted, note) => verdict(row(accepted, note)).label;
  for (const [accepted, note] of [[true, "x — verdict WIN: better"], [true, "x — verdict TIE: within noise"], [false, "x — verdict LOSS: worse"], [false, "x — not selected: sibling c1 scored higher by 0.05; not gated itself"],
    [false, "not admitted: below the cutoff; verdict WIN vs its parent"], [true, "admitted to the pool at rank 3 of 4; verdict LOSS vs its parent"]])
    assert.equal(badge(accepted, note).toUpperCase(), attemptLabel(row(accepted, note)).toUpperCase());
  assert.equal(badge(true, null), "kept");
  assert.equal(badge(true, "within noise … kept as a statistical tie"), "kept");
  assert.equal(badge(false, "mutate timed out"), "reject");
  assert.equal(badge(null, "mutating"), "running");
  assert.deepEqual([verdict(row(true, "verdict TIE")).cls, verdict(row(true, "verdict TIE")).vcls], ["kept", "v-tie"]);
});
