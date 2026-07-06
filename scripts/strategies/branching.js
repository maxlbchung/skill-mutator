// Branching search — K-fanout keep-best (design v4 §3.2). Each round produces `width` candidates
// all rooted at the current incumbent, evaluates them all, keeps the highest-composite one iff it
// clears minImprovement, and records the rest as REJECTED siblings (visible in the dashboard
// clustered under one round via sibling_group).
//
// Diversity WITHOUT temperature: each candidate's briefingHint names the sibling summaries produced
// so far this round, so the mutator can deliberately branch away from what it just tried.

import crypto from "node:crypto";
import { gateDecision } from "./gate.js";

export default {
  id: "branching",
  label: "Branching (K-fanout keep-best)",
  description: "Fan out K candidates per round from the incumbent; keep the best if it beats the composite.",
  needsRefs: false,

  planRound(ctx) {
    const width = Math.max(1, Number(ctx.strategyOpts?.width ?? 3));
    const siblingGroup = `br-${ctx.round}-${crypto.randomBytes(3).toString("hex")}`;
    // The hint is empty on the first candidate; each subsequent candidate sees the summaries emitted
    // so far in-round. The driver splices in the running sibling list when it builds the briefing.
    const candidates = [];
    for (let i = 0; i < width; i++) {
      candidates.push({
        parentHash: ctx.incumbent.candidateHash,
        refHashes: [],
        briefingHint: i === 0
          ? `You are producing candidate 1 of ${width} for this round — a branching search will pick the best.`
          : `You are producing candidate ${i + 1} of ${width}. The prior siblings this round are listed below; produce a DIFFERENT change.`,
        role: "candidate",
        siblingGroup,
      });
    }
    return { candidates };
  },

  integrateRound(ctx, results) {
    // Pick the highest-composite result that actually built + scored; ties broken by lowest cost then
    // by first index (stable, so re-runs pick the same winner).
    const scored = results
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r?.scored?.avg?.composite != null);
    if (!scored.length) return { keeps: [], incumbentHash: ctx.incumbent.candidateHash, note: "no candidate scored", poolSnapshot: null };
    scored.sort((a, b) => (b.r.scored.avg.composite - a.r.scored.avg.composite) || ((a.r.scored.avg.cost ?? 0) - (b.r.scored.avg.cost ?? 0)) || (a.i - b.i));
    const winner = scored[0];
    const g = gateDecision(winner.r, ctx); // the winner alone faces the paired-noise gate
    const keeps = results.map((_, i) => ({ index: i, kept: g.kept && i === winner.i }));
    return {
      keeps,
      incumbentHash: g.kept ? winner.r.cand.hash : ctx.incumbent.candidateHash,
      note: g.note,
      poolSnapshot: null,
    };
  },
};
