// Greedy hill-climb — today's algorithm, wrapped in the Strategy interface (design v4 §3.2). One
// candidate per round rooted at the current incumbent; keep iff the composite delta clears the
// paired-noise gate (gate.js — max(minImprovement, gateZ·SE); gateZ=0 restores the raw
// minImprovement gate, the byte-parity target for §7 back-compat).

import { gateDecision } from "./gate.js";

export default {
  id: "greedy",
  label: "Hill-climb (greedy)",
  description: "Single-agent greedy search: one change per round, keep only if the composite improves.",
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
    return {
      keeps: [{ index: 0, kept: g.kept }],
      incumbentHash: g.kept ? r.cand.hash : ctx.incumbent.candidateHash,
      note: g.note,
      poolSnapshot: null,
    };
  },
};
