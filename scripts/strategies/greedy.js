// Greedy hill-climb (design v4 §3.2). One candidate per round rooted at the current incumbent; the
// lenient paired-noise gate (gate.js) decides: decisive wins and statistical ties become the new
// incumbent, decisive losses are discarded. gateZ=0 restores the raw minImprovement gate.

import { gateDecision } from "./gate.js";

export default {
  id: "greedy",
  label: "Hill-climb (greedy)",
  description: "Single-agent greedy search: one change per round, kept unless the composite is decisively worse.",
  needsRefs: false,

  // One candidate off the current incumbent, no sibling grouping.
  planRound(ctx) {
    return {
      candidates: [
        {
          parentHash: ctx.incumbent.candidateHash,
          refHashes: [],
          briefingHint: null,
          role: null,
          siblingGroup: null,
        },
      ],
    };
  },

  // One result → one KEEP/REJECT decision.
  integrateRound(ctx, results) {
    const r = results[0];
    if (!r) return { keeps: [], incumbentHash: ctx.incumbent.candidateHash, note: null, poolSnapshot: null };
    const g = gateDecision(r, ctx);
    // note rides on the keep entry so loop.js persists it to attempts.note — the change history must
    // show the mutator "statistical tie", not "won" (the round-level note is console-only).
    // train: true — greedy trains its candidate even when rejected. One serial lineage means the
    // next round's mutator is the one that made this attempt; the train delta tells it whether the
    // idea worked on the failing tasks (val alone can't say — see the cipherbank rounds 8-13 loop).
    return {
      keeps: [{ index: 0, kept: g.kept, verdict: g.verdict, train: true, note: g.note }],
      incumbentHash: g.kept ? r.cand.hash : ctx.incumbent.candidateHash,
      note: g.note,
      verdict: g.verdict,
      poolSnapshot: null,
    };
  },
};
