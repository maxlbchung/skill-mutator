// Two different questions about a run's kept skills:
//
//   incumbentAttempt  — where does the SEARCH stand? The skill the next round mutates.
//   championAttempt   — which skill should be SHIPPED, tested and reported? The best one kept.
//
// They differ on greedy/branching because the gate keeps statistical ties: a kept skill may be slightly
// worse than the one it replaced, so the last kept skill is a random walk's endpoint while the best kept
// one is the run's actual result. On a run with pool snapshots (population) both are the best-composite
// member of the LATEST snapshot: there attempts.accepted only means "admitted to the pool", and the pool
// never evicts its leader, so its leader already is the best so far.
//
// Pure (attempt rows in, one attempt row out) so it stays unit-testable. The browser can't import this
// file, so webpages/pages/lineage.js mirrors championAttempt; test/lineage.test.mjs holds them together.

// The latest snapshot's leader, as its BIRTH attempt (first row with its hash — that one carries the
// round and train-scale scores). null without a usable snapshot.
function poolLeader(attempts) {
  const latest = [...attempts].reverse().find((a) => a?.pool_snapshot);
  if (!latest) return null;
  try {
    const pool = JSON.parse(latest.pool_snapshot);
    const best = (Array.isArray(pool) ? pool : [])
      .filter((m) => m?.hash && m.composite != null)
      .sort((a, b) => b.composite - a.composite)[0];
    return best ? attempts.find((a) => a.candidate_hash === best.hash) ?? null : null;
  } catch {
    return null; // malformed snapshot → the accepted-row rules
  }
}

const keptRows = (attempts) => attempts.filter((a) => a?.accepted && a.candidate_hash);

// The skill the search currently builds on: pool leader, else the last kept attempt.
export function incumbentAttempt(attempts) {
  return poolLeader(attempts) ?? keptRows(attempts).at(-1) ?? null;
}

// The run's result: pool leader, else the kept attempt with the highest validation composite
// (attempts.val_composite, seed included; the earliest wins a tie — later equals added nothing).
// Runs recorded before that column existed have no values to rank and keep the last-kept rule.
export function championAttempt(attempts) {
  const leader = poolLeader(attempts);
  if (leader) return leader;
  const kept = keptRows(attempts);
  if (!kept.length || kept.some((a) => a.val_composite == null)) return kept.at(-1) ?? null;
  return kept.reduce((best, a) => (a.val_composite > best.val_composite ? a : best));
}

// The champion LINEAGE: every attempt that was the run's champion at some round, in round order from
// the seed (round 0) to the current champion — championAttempt() replayed over each round prefix,
// deduped by genome. This is what "test every round" means for the test runner: a round that produced no
// new best introduces no new test subject, so the distinct champions ARE the per-round test subjects (the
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
