// Who is a run's champion? On a run with pool snapshots (population), attempts.accepted only means
// "ADMITTED to the pool" — the last-accepted attempt can be the pool's WORST member — so the champion
// is the best-composite member of the LATEST snapshot: the same genome strategies/population.js names
// incumbent and loop.js reports at the end of the run. Without snapshots (greedy/branching), accepted
// does mean "became the incumbent", so the last accepted, hash-bearing attempt wins.
//
// Pure (attempt rows in, one attempt row out) so it stays unit-testable; the lineage SPA mirrors this
// rule client-side in webpages/pages/lineage.js (lastChampion), which works on parsed pools instead.
// The attempt that INTRODUCED `hash` into the run: the first ACCEPTED row with it (the admission that
// bought train scores), else the first row with it. Accepted-first matters because content addressing
// lets an identical genome appear earlier as a rejected (untrained, NULL-score) child — resolving the
// champion to that row would hand the loop/dashboard an incumbent with no scores.
export function birthAttempt(attempts, hash) {
  if (!hash) return null;
  return attempts.find((a) => a?.candidate_hash === hash && a.accepted)
    ?? attempts.find((a) => a?.candidate_hash === hash)
    ?? null;
}

export function championAttempt(attempts) {
  const latest = [...attempts].reverse().find((a) => a?.pool_snapshot);
  if (latest) {
    try {
      const pool = JSON.parse(latest.pool_snapshot);
      const best = (Array.isArray(pool) ? pool : [])
        .filter((m) => m?.hash && m.composite != null)
        .sort((a, b) => b.composite - a.composite)[0];
      // the leader's BIRTH attempt carries the round + train-scale scores
      const att = best ? birthAttempt(attempts, best.hash) : null;
      if (att) return att;
    } catch {} // malformed snapshot → fall through to the last-accepted rule
  }
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    if (a.accepted && a.candidate_hash) return a;
  }
  return null;
}

// The champion LINEAGE: every attempt that was the run's champion at some round, in round order from
// the seed (round 0) to the current champion — championAttempt() replayed over each round prefix,
// deduped by genome. This is what "test every round" means for the test runner: a round that kept the
// incumbent introduces no new genome, so the distinct champions ARE the per-round test subjects (the
// test curve is a step function between them). A leader that regains the title after a pool cull
// keeps its first entry (its evaluation is content-addressed — re-listing it would measure nothing new).
export function championLineage(attempts) {
  const maxRound = attempts.reduce((m, a) => Math.max(m, a?.round ?? 0), 0);
  const out = [];
  const seen = new Set();
  for (let r = 0; r <= maxRound; r++) {
    const c = championAttempt(attempts.filter((a) => (a?.round ?? 0) <= r));
    if (c?.candidate_hash && !seen.has(c.candidate_hash)) {
      seen.add(c.candidate_hash);
      out.push(c);
    }
  }
  return out;
}
