// ─── CLEAN EXTRACT from skill-eval ──────────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/metrics.js @ f5fa677 (2026-06-15). Provenance: CLEAN EXTRACT — only
// the three self-contained pure functions `cellCost` / `cellMeanScore` / `cellEffort` are taken.
// metrics.js's 17 baseline / 8 control roll-up refs live in functions we do NOT take (sessionRollup /
// overTime), so they stay behind. `pricing` is supplied by the mutator config (scripts/config.js),
// not skill-eval's. On re-sync, diff these three functions against metrics.js by hand.
// ────────────────────────────────────────────────────────────────────────────────────────────────

// COST: price-weighted token sum × per-model base rate → dollars. Skill carry INCLUDED.
// Weights track per-token compute; a flat 1/1/1/1 sum is banned (it optimizes length). `row` must
// carry `model` (cellsFor() joins it from the evaluation row, since v2 cells don't store the model).
export function cellCost(row, cfg) {
  const w = cfg.pricing.weights;
  const rate = cfg.pricing.inputPerMTok[row.model];
  if (rate == null) return null;
  const weighted =
    (row.input_tokens || 0) * w.input +
    (row.cache_creation_tokens || 0) * w.cacheCreation +
    (row.cache_read_tokens || 0) * w.cacheRead +
    (row.output_tokens || 0) * w.output;
  return (weighted * rate) / 1e6;
}

// EFFORT: output + steps, unweighted — the behavior axis, insensitive to prompt size.
export function cellEffort(row) {
  return (row.output_tokens || 0) + (row.steps || 0);
}

export function cellMeanScore(row) {
  return row.total > 0 ? row.score_sum / row.total : null;
}
