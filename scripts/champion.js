// Who is a run's champion? On a run with pool snapshots (population), attempts.accepted only means
// "ADMITTED to the pool" — the last-accepted attempt can be the pool's WORST member — so the champion
// is the best-composite member of the LATEST snapshot: the same genome strategies/population.js names
// incumbent and loop.js reports at the end of the run. Without snapshots (greedy/branching), accepted
// does mean "became the incumbent", so the last accepted, hash-bearing attempt wins.
//
// Pure (attempt rows in, one attempt row out) so it stays unit-testable; the lineage SPA mirrors this
// rule client-side in webpages/pages/lineage.js (lastChampion), which works on parsed pools instead.
export function championAttempt(attempts) {
  const latest = [...attempts].reverse().find((a) => a?.pool_snapshot);
  if (latest) {
    try {
      const pool = JSON.parse(latest.pool_snapshot);
      const best = (Array.isArray(pool) ? pool : [])
        .filter((m) => m?.hash && m.composite != null)
        .sort((a, b) => b.composite - a.composite)[0];
      // the leader's BIRTH attempt (first row with its hash) carries the round + train-scale scores
      const att = best ? attempts.find((a) => a.candidate_hash === best.hash) : null;
      if (att) return att;
    } catch {} // malformed snapshot → fall through to the last-accepted rule
  }
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    if (a.accepted && a.candidate_hash) return a;
  }
  return null;
}
