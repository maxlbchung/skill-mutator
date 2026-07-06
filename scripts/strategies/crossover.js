// Crossover — merge two prior kept genomes (design v4 §3.2). One candidate per round rooted at the
// current incumbent, but the mutator receives a SECOND parent (a --ref dir via mutate.js) and is
// asked to combine strengths. The second parent is picked from the run's history according to
// strategyOpts.parent2:
//
//   top-2       (default) the second-highest-composite kept genome
//   random-kept a random kept genome (excluding the incumbent)
//   last-rejected the most recent REJECTED candidate — a diagnostic "salvage a rejected idea" mode

import { gateDecision } from "./gate.js";

function pickParent2(ctx) {
  const mode = ctx.strategyOpts?.parent2 ?? "top-2";
  const attempts = ctx.attempts ?? [];
  const kept = attempts.filter((a) => a.accepted && a.candidate_hash && a.candidate_hash !== ctx.incumbent.candidateHash);
  if (mode === "last-rejected") {
    for (let i = attempts.length - 1; i >= 0; i--) {
      const a = attempts[i];
      if (!a.accepted && a.candidate_hash && a.candidate_hash !== ctx.incumbent.candidateHash) return a.candidate_hash;
    }
    return null;
  }
  if (mode === "random-kept") {
    if (!kept.length) return null;
    return kept[Math.floor(Math.random() * kept.length)].candidate_hash;
  }
  // top-2: sort kept by composite desc, take the FIRST one that isn't the incumbent.
  kept.sort((a, b) => (b.composite ?? -Infinity) - (a.composite ?? -Infinity));
  return kept[0]?.candidate_hash ?? null;
}

export default {
  id: "crossover",
  label: "Crossover (merge two parents)",
  description: "Combine the current incumbent with a prior kept genome; keep if the composite improves.",
  needsRefs: true,

  planRound(ctx) {
    const parent2 = pickParent2(ctx);
    if (!parent2) {
      // No eligible second parent yet — degrade to a greedy round rather than error out. This is what
      // happens on the very first crossover round; subsequent rounds have history to draw from.
      return {
        candidates: [{
          parentHash: ctx.incumbent.candidateHash,
          refHashes: [],
          briefingHint: "(no eligible second parent yet — falling back to a single-parent mutate this round)",
          role: null,
          siblingGroup: null,
        }],
      };
    }
    return {
      candidates: [{
        parentHash: ctx.incumbent.candidateHash,
        refHashes: [parent2],
        briefingHint: `You are performing a CROSSOVER: your working directory holds parent 1 (the incumbent). Parent 2's genome is available read-only at the directory named in the MERGE section of your instructions. Combine each parent's strengths in ONE change.`,
        role: "crossover",
        siblingGroup: null,
      }],
    };
  },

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
