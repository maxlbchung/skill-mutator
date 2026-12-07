// Branching search — one round objective, K attempts (design v4 §3.2). The FIRST attempt decides
// the single improvement this round pursues (the ROUND OBJECTIVE, stated in its summary) and
// implements it; every later attempt sees that objective plus the implementations so far and
// produces a DIFFERENT IMPLEMENTATION of the SAME objective. All `width` attempts root at the
// current incumbent; all are evaluated; the highest-composite one is kept unless it fails the
// lenient paired-noise gate (gate.js — ties kept, decisive losses rejected), and the rest are
// recorded as REJECTED siblings (visible in the dashboard clustered under one round via
// sibling_group). Divergent "try something different" exploration is the population strategy's
// job — branching concentrates its K shots on one target.

import crypto from "node:crypto";
import { gateDecision } from "./gate.js";

export default {
  id: "branching",
  label: "Branching (K attempts, keep best)",
  description: "Decide one improvement objective per round, then fan out K attempts at it from the incumbent; keep the best if it clears the gate.",
  needsRefs: false,

  planRound(ctx) {
    const width = Math.max(1, Number(ctx.strategyOpts?.width ?? 3));
    const siblingGroup = `br-${ctx.round}-${crypto.randomBytes(3).toString("hex")}`;
    // Attempt 1 decides the round objective; later attempts re-implement it. The driver splices the
    // running objective + implementation list (siblingContext below) when it builds each briefing.
    const candidates = [];
    for (let i = 0; i < width; i++) {
      candidates.push({
        parentHash: ctx.incumbent.candidateHash,
        refHashes: [],
        briefingHint: i === 0
          ? `You are attempt 1 of ${width} this round. A branching search makes ${width} attempts at ONE improvement and keeps the best. First DECIDE the single most valuable improvement this round should pursue — the ROUND OBJECTIVE: which failure or part of the skill to fix, and what outcome you expect — then implement your best attempt at it. State the objective plainly in your returned summary; the other attempts will implement the SAME objective in different ways.`
          : `You are attempt ${i + 1} of ${width} this round. Every attempt pursues the SAME round objective — decided by the first attempt and shown below with the implementations so far. Produce a DIFFERENT IMPLEMENTATION of that objective: same target problem and intended outcome, a different way of achieving it. Do NOT switch to a different problem. If no objective is shown below (earlier attempts failed to build), decide it yourself as attempt 1 would.`,
        role: "candidate",
        siblingGroup,
      });
    }
    return { candidates };
  },

  // How the driver frames earlier siblings in a later attempt's briefing: the first successful
  // attempt's summary IS the round objective; the rest are prior implementations to differ from.
  siblingContext(summaries) {
    const L = [`Round objective (set by the first successful attempt): ${summaries[0]}`];
    if (summaries.length > 1) {
      L.push("Implementations tried so far this round:");
      summaries.forEach((s, j) => L.push(`  ${j + 1}. ${s}`));
    }
    return "\n\n" + L.join("\n");
  },

  integrateRound(ctx, results) {
    // Pick the highest-composite result that actually built + scored; ties broken by lowest cost then
    // by first index (stable, so re-runs pick the same winner).
    const scored = results
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r?.scored?.avg?.composite != null);
    // Still one (rejecting) keep entry per result: a built candidate whose composite never landed must
    // get its row settled, or it stays accepted=NULL and every resume re-opens this generation.
    if (!scored.length) return { keeps: results.map((_, i) => ({ index: i, kept: false, note: null })), incumbentHash: ctx.incumbent.candidateHash, note: "no candidate scored", poolSnapshot: null };
    scored.sort((a, b) => (b.r.scored.avg.composite - a.r.scored.avg.composite) || ((a.r.scored.avg.cost ?? 0) - (b.r.scored.avg.cost ?? 0)) || (a.i - b.i));
    const winner = scored[0];
    const g = gateDecision(winner.r, ctx); // the winner alone faces the paired-noise gate
    // The gate note rides on the WINNER's keep entry so loop.js persists it to attempts.note.
    const keeps = results.map((_, i) => ({ index: i, kept: g.kept && i === winner.i, note: i === winner.i ? g.note : null }));
    return {
      keeps,
      incumbentHash: g.kept ? winner.r.cand.hash : ctx.incumbent.candidateHash,
      note: g.note,
      poolSnapshot: null,
    };
  },
};
