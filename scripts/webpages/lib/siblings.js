// Sibling-aware round grouping (v4 branching/population). A single round can hold MORE THAN ONE
// attempt — greedy emits one (sequence 0), branching/population emit `width`/`children` siblings
// (sequence 0..M-1) sharing one `sibling_group`. The dashboard was built for the single-candidate
// (greedy) shape and collapsed siblings by round, so the last-written sibling clobbered the rest in
// the timeline while the detail page kept the FIRST — the "card says timed out, detail says kept"
// contradiction. These two pure helpers are the shared source of truth for both views.
//
// Pure + DOM-free on purpose: imported by the SPA (dashboard.js) AND unit-tested in node
// (test/siblings.test.mjs), and inlined-in-spirit by server.js roundView so card and detail agree.

// Group attempts into per-round clusters, rounds ascending, siblings within a round by sequence.
// Input may be in any order; output is stable and sorted.
export function groupRounds(attempts) {
  const byRound = new Map();
  for (const a of attempts ?? []) {
    const k = a.round;
    if (!byRound.has(k)) byRound.set(k, []);
    byRound.get(k).push(a);
  }
  return [...byRound.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([round, siblings]) => ({
      round,
      siblings: siblings.slice().sort((p, q) => (p.sequence ?? 0) - (q.sequence ?? 0)),
    }));
}

// The one sibling that REPRESENTS a round wherever a single stand-in is needed (curve point, detail
// default, picker label): the KEPT one if any, else the highest-composite scored one, else the best
// VALIDATION-scored one (train evals are deferred, so a rejected round has no train composite), else —
// when the whole round failed to score (e.g. every child timed out) — the last sibling. Both the
// timeline card and the detail page resolve through THIS, so they can never again disagree.
export function representative(siblings) {
  const sibs = siblings ?? [];
  if (!sibs.length) return null;
  const kept = sibs.find((s) => s.accepted === true);
  if (kept) return kept;
  const scored = sibs.filter((s) => s.composite != null);
  if (scored.length) return scored.reduce((best, s) => (s.composite > best.composite ? s : best));
  const valScored = sibs.filter((s) => s.val?.composite != null);
  if (valScored.length) return valScored.reduce((best, s) => (s.val.composite > best.val.composite ? s : best));
  return sibs[sibs.length - 1];
}
