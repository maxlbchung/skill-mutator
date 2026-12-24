// Branching search — one round objective, K attempts (design v4 §3.2). The FIRST attempt decides
// the single improvement this round pursues (the ROUND OBJECTIVE, stated in the `objective` field of its
// result) and implements it; every later attempt sees that objective plus the implementations so far and
// produces a DIFFERENT IMPLEMENTATION of the SAME objective. All `width` attempts root at the
// current incumbent; all are evaluated; the highest-composite one is kept unless it fails the
// lenient paired-noise gate (gate.js — ties kept, decisive losses rejected), and the rest are
// recorded as REJECTED siblings (visible in the dashboard clustered under one round via
// sibling_group) whose note says they lost to a sibling, not that the idea failed. Divergent "try
// something different" exploration is the population strategy's job — branching concentrates its K
// shots on one target.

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
          ? `You are attempt 1 of ${width} this round. A branching search makes ${width} attempts at ONE improvement and keeps the best. First DECIDE the single most valuable improvement this round should pursue — the ROUND OBJECTIVE: which failure or part of the skill to fix, and what outcome you expect — then implement your best attempt at it. Add one field to your final JSON, "objective": one sentence naming the problem and the intended outcome, but not your way of getting there; the other attempts are given it and will implement it in different ways.`
          : `You are attempt ${i + 1} of ${width} this round. Every attempt pursues the SAME round objective — decided by the first attempt and shown below with the implementations so far. Produce a DIFFERENT IMPLEMENTATION of that objective: same target problem and intended outcome, a different way of achieving it. Do NOT switch to a different problem. If no objective is shown below (earlier attempts failed to build), decide it yourself as attempt 1 would.`,
        role: "candidate",
        siblingGroup,
      });
    }
    return { candidates };
  },

  // How the driver frames earlier siblings ({ objective, summary, label }, oldest first) in a later
  // attempt's briefing: the first successful attempt's objective is the round's; every one of them is an
  // implementation to differ from. An attempt that stated no objective leaves its summary to stand in.
  siblingContext(siblings) {
    return "\n\n" + [
      `Round objective (set by the first successful attempt): ${siblings[0].objective ?? siblings[0].summary}`,
      "Implementations so far this round (not scored yet; yours must differ from each):",
      ...siblings.map((s) => `- ${s.label}: ${s.summary} (diff: ../history/round-${s.label}.diff)`),
    ].join("\n");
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
    // The gate note rides on the WINNER's keep entry so loop.js persists it to attempts.note. A losing
    // sibling never faced the gate: say so, or a good implementation that came second reads as a failure.
    const best = winner.r.scored.avg.composite;
    const keeps = results.map((r, i) => {
      if (i === winner.i) return { index: i, kept: g.kept, verdict: g.verdict, note: g.note };
      const c = r?.scored?.avg?.composite;
      const note = c == null ? null
        : c === best ? `not selected: tied with sibling c${winner.i}, which was preferred on cost or order; not gated itself`
        : `not selected: sibling c${winner.i} scored higher by ${(best - c).toFixed(4)}; not gated itself`;
      return { index: i, kept: false, verdict: null, note };
    });
    return {
      keeps,
      incumbentHash: g.kept ? winner.r.cand.hash : ctx.incumbent.candidateHash,
      note: g.note,
      verdict: g.verdict,
      poolSnapshot: null,
    };
  },
};
