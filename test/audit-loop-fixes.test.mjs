// Regression guards for the loop/strategy/score audit fixes. Pure — no DB, no network, no spend.
import test from "node:test";
import assert from "node:assert/strict";
import { scoreDeltas, assembleStagedFiles } from "../scripts/loop.js";
import { championAttempt, birthAttempt } from "../scripts/champion.js";
import { activeMetrics, maximizeSentence, defaultCompositeFrom } from "../scripts/formulas.js";
import greedy from "../scripts/strategies/greedy.js";
import branching from "../scripts/strategies/branching.js";

const snap = (arr) => JSON.stringify(arr.map(([hash, composite]) => ({ hash, composite })));

test("scoreDeltas: a missing metric yields null, never x − null coerced to x", () => {
  const inc = { eval: 0.5, cost: 2, steps: 10, composite: -0.3 };
  assert.deepEqual(scoreDeltas({ eval: 0.7, cost: 1, steps: 12, composite: -0.1 }, inc),
    { eval: 0.7 - 0.5, cost: -1, steps: 2, composite: -0.1 - -0.3 });
  const d = scoreDeltas({ eval: null, cost: null, steps: null, composite: null }, inc);
  assert.deepEqual(d, { eval: null, cost: null, steps: null, composite: null });
  assert.deepEqual(scoreDeltas({ eval: 1, cost: 1, steps: 1, composite: 1 }, null),
    { eval: null, cost: null, steps: null, composite: null });
});

test("greedy: a candidate whose composite never landed is rejected, not kept on −incumbent", () => {
  // Before the fix Δcomposite was (null − (−0.3)) = +0.3 → kept by the gate.
  const deltas = scoreDeltas({ eval: null, cost: null, steps: null, composite: null }, { eval: 0, cost: 1, steps: 1, composite: -0.3 });
  const out = greedy.integrateRound(
    { incumbent: { candidateHash: "seed" }, minImprovement: 0, gateZ: 0 },
    [{ ok: true, cand: { hash: "c" }, scored: { avg: { composite: null } }, deltas }],
  );
  assert.equal(out.keeps[0].kept, false);
  assert.equal(out.incumbentHash, "seed");
});

test("branching: nothing scored still settles every row (one rejecting keep per result)", () => {
  const out = branching.integrateRound(
    { incumbent: { candidateHash: "seed" }, minImprovement: 0, gateZ: 0 },
    [{ ok: true, cand: { hash: "a" }, scored: { avg: { composite: null } }, deltas: { composite: null } }, { ok: false }],
  );
  assert.deepEqual(out.keeps.map((k) => [k.index, k.kept]), [[0, false], [1, false]]);
  assert.equal(out.incumbentHash, "seed");
});

test("birthAttempt / championAttempt: an earlier REJECTED copy of the leader's genome is not its birth row", () => {
  const attempts = [
    { round: 0, sequence: 0, candidate_hash: "seed", accepted: 1, composite: 0.5 },
    // round 1: child H scored but truncated out of the pool — rejected, never trained (NULL scores)
    { round: 1, sequence: 0, candidate_hash: "H", accepted: 0, composite: null,
      pool_snapshot: snap([["seed", 0.5]]) },
    // round 2: an identical genome H is produced again and admitted as the leader
    { round: 2, sequence: 0, candidate_hash: "H", accepted: 1, composite: 0.8,
      pool_snapshot: snap([["H", 0.9], ["seed", 0.5]]) },
  ];
  const champ = championAttempt(attempts);
  assert.equal(champ.round, 2);
  assert.equal(champ.composite, 0.8);
  assert.equal(birthAttempt(attempts, "H").round, 2);
  // no accepted copy → first row with the hash (old behavior preserved)
  assert.equal(birthAttempt(attempts.slice(0, 2), "H").round, 1);
  assert.equal(birthAttempt(attempts, "missing"), null);
  assert.equal(birthAttempt(attempts, null), null);
});

test("activeMetrics: a zero-coefficient term is not 'read' — the briefing says it does not count", () => {
  const f = defaultCompositeFrom({ wCost: 0, wSteps: 0.02 });
  const m = activeMetrics(f);
  assert.ok(m.has("eval") && m.has("steps"));
  assert.ok(!m.has("cost"));
  assert.match(maximizeSentence(f), /cost does not count/);
  // untouched default: all three active, sentence unchanged
  assert.equal(activeMetrics(defaultCompositeFrom({ wCost: 0.1, wSteps: 0.02 })).size, 3);
});

test("assembleStagedFiles: past-attempt evidence is pinned to the run's eval fingerprint", () => {
  // Shared store: genome g has this run's eval (fp-mine) AND a NEWER eval from another run (fp-other).
  const evals = [
    { id: "mine", genome_hash: "g", model: "m", eval_fingerprint: "fp-mine", created_at: 1 },
    { id: "other", genome_hash: "g", model: "m", eval_fingerprint: "fp-other", created_at: 2 },
  ];
  const db = {
    attemptsFor: () => [{ round: 1, sequence: 0, candidate_hash: "g", parent_hash: null, accepted: 1 }],
    excerptsFor: (id) => [{ task: "t", replicate: 0, excerpt: `from ${id}` }],
    evaluationFor: ({ genomeHash, model, evalFingerprint }) =>
      evals.filter((e) => e.genome_hash === genomeHash && e.model === model && (evalFingerprint === undefined || e.eval_fingerprint === evalFingerprint))
        .sort((a, b) => b.created_at - a.created_at)[0] ?? null,
  };
  const args = { db, suite: { tasks: [], suiteId: "s", split: "train" }, runId: "r", basis: null, models: ["m"], replicates: 1 };
  const pick = (staged) => staged.find((f) => f.rel === "evidence/attempts/round-1/t-rep0.md")?.content;
  assert.equal(pick(assembleStagedFiles({ ...args, evalFingerprint: "fp-mine" })), "from mine");
  assert.equal(pick(assembleStagedFiles(args)), "from other", "no fingerprint → legacy newest-wins");
});
