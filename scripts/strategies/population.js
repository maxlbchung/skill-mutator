// Population — a lightweight generational GA (design v4 §3.2). Maintains a pool of N genomes with
// composite scores in ctx.state.pool. Each generation: produce M children via rank-weighted parent
// selection (with probability crossoverRate each child is a two-parent crossover, else a single-
// parent mutate). Kept children are inserted into the pool; the pool is truncated to N by dropping
// the worst.
//
// On resume: the driver reads the most recent non-null attempts.pool_snapshot for the run and
// rehydrates ctx.state.pool. Round 0's pool is [{hash: seed, composite: seedComposite}].

import crypto from "node:crypto";

// Rank-weighted selection: rank 1 (best) has weight N, rank 2 has weight N-1, …, rank N has weight 1.
// A stronger tilt (e.g. exponential) is easy to swap in; rank is chosen for its transparency + its
// insensitivity to score-scale under different formulas.
function rankPick(pool, excludeHash = null) {
  const sorted = [...pool]
    .filter((e) => e.hash !== excludeHash)
    .sort((a, b) => (b.composite ?? -Infinity) - (a.composite ?? -Infinity));
  if (!sorted.length) return null;
  const weights = sorted.map((_, i) => sorted.length - i);
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < sorted.length; i++) {
    r -= weights[i];
    if (r <= 0) return sorted[i].hash;
  }
  return sorted[0].hash;
}

function ensurePool(ctx) {
  if (!ctx.state.pool) {
    // Fresh state — seed the pool with the current incumbent (= the seed on gen 0, or whatever the
    // driver rehydrated on resume before calling planRound). Composite must be GATE-scale
    // (incumbentGateScores: validation with --val, train otherwise): children are inserted with
    // gate composites (loop.js results[].scored), so a train-scale seed would rank on a different
    // suite than everything it competes with.
    const comp = ctx.incumbentGateScores?.composite ?? ctx.incumbent.scores?.composite ?? -Infinity;
    ctx.state.pool = [{ hash: ctx.incumbent.candidateHash, composite: comp }];
  }
}

export default {
  id: "population",
  label: "Population (lightweight GA)",
  description: "Maintain a pool of N genomes; each generation, produce M children via mutate + crossover, evict the worst.",
  needsRefs: true,

  planRound(ctx) {
    const M = Math.max(1, Number(ctx.strategyOpts?.children ?? 2));
    const crossoverRate = Math.max(0, Math.min(1, Number(ctx.strategyOpts?.crossoverRate ?? 0.5)));
    ensurePool(ctx);
    const siblingGroup = `pop-${ctx.round}-${crypto.randomBytes(3).toString("hex")}`;
    const candidates = [];
    for (let i = 0; i < M; i++) {
      const parentHash = rankPick(ctx.state.pool);
      let refHashes = [];
      const doCross = ctx.state.pool.length >= 2 && Math.random() < crossoverRate;
      if (doCross) {
        const p2 = rankPick(ctx.state.pool, parentHash);
        if (p2) refHashes = [p2];
      }
      candidates.push({
        parentHash,
        refHashes,
        briefingHint: refHashes.length
          ? `You are producing child ${i + 1} of ${M} for generation ${ctx.round} — a CROSSOVER of two parents. The second parent's genome is available read-only at the directory named in the MERGE section of your instructions.`
          : `You are producing child ${i + 1} of ${M} for generation ${ctx.round} — a single-parent MUTATE off a rank-picked pool member.`,
        role: refHashes.length ? "cross-child" : "mut-child",
        siblingGroup,
      });
    }
    return { candidates };
  },

  integrateRound(ctx, results) {
    ensurePool(ctx);
    const N = Math.max(1, Number(ctx.strategyOpts?.pool ?? 4));
    // Keep integration side-effect-free: validation selects the tentative pool before those children
    // receive train evaluations, so the driver may need to recompute selection after a train failure.
    const pool = ctx.state.pool.map((e) => ({ ...e }));
    const existingHashes = new Set(pool.map((e) => e.hash));
    const firstChildByHash = new Map();
    // Insert each scored child into the pool; keep unique hashes only.
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r?.cand?.hash || r.scored?.avg?.composite == null) continue;
      if (!firstChildByHash.has(r.cand.hash)) firstChildByHash.set(r.cand.hash, i);
      if (pool.some((e) => e.hash === r.cand.hash)) continue;
      pool.push({ hash: r.cand.hash, composite: r.scored.avg.composite });
    }
    // Truncate to the top N by composite.
    pool.sort((a, b) => (b.composite ?? -Infinity) - (a.composite ?? -Infinity));
    const nextPool = pool.slice(0, N);
    const leader = nextPool[0];
    // A child is "kept" in the DB sense if it survived the truncation.
    const kept = results.map((r, i) => ({
      index: i,
      kept: !!r?.cand?.hash
        && !existingHashes.has(r.cand.hash)
        && firstChildByHash.get(r.cand.hash) === i
        && nextPool.some((e) => e.hash === r.cand.hash),
    }));
    return {
      keeps: kept,
      incumbentHash: leader?.hash ?? ctx.incumbent.candidateHash,
      note: `pool[${nextPool.length}/${N}] leader ${leader?.hash?.slice(0, 12)} composite ${leader?.composite?.toFixed(4)}`,
      // Snapshot of the pool at end of generation — sits on the LAST sibling row for the round so
      // resume can rehydrate the pool state without re-scoring genomes.
      poolSnapshot: nextPool.map((e) => ({ hash: e.hash, composite: e.composite })),
    };
  },
};
