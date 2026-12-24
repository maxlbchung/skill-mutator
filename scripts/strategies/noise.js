// noise.js — the statistics behind the lenient gate's noise band (pipeline §2).
// Pure functions only; gate.js consumes tMultiplier, loop.js the rest.
//
//   pairedTaskDeltas(cand, base)  per-task composite deltas, candidate − baseline, from per-task score
//                     rows keyed by model. A task's deltas are AVERAGED ACROSS MODELS first, so one
//                     task is one observation: the same task under two models shares its difficulty
//                     swing, and counting it twice would overstate n and shrink the SE.
//
//   pooledPaired(own, prior)  turn those deltas into the gate statistic {mean, n, se, df}.
//                     SE = sqrt(v/n) over the candidate's OWN task count (more rounds sharpen the
//                     noise ESTIMATE, never the candidate's actual sampling error). v is the sample
//                     variance of the candidate's own deltas, and — once the run holds at least
//                     MIN_PRIOR_COMPARISONS earlier comparisons — a df-weighted mix of that with the
//                     MEDIAN of the earlier comparisons' variances.
//                       · Plain variance, not a MAD: per-task deltas are mostly zeros and tiny cost
//                         wiggles with a few boundary tasks carrying all the movement. The MAD sees
//                         only the majority, reads ~0.15x the true SE, and turned a nominal 16% false
//                         rejection rate into ~40%.
//                       · The median ACROSS comparisons is where robustness belongs: one earlier
//                         round that blew up cannot widen every later round's band. A median of one or
//                         two is not robust, hence the minimum.
//
//   tMultiplier(z, df)  the Student-t quantile at the same tail probability as z under the normal —
//                     the gate's SE multiplier. Low df (early rounds, small suites) fattens the band
//                     automatically; it converges to z as df accumulate. df absent → z exactly.

export const MIN_PRIOR_COMPARISONS = 3;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Unbiased sample variance; null under 2 values (a single delta says nothing about spread).
export function sampleVariance(xs) {
  if (!((xs?.length ?? 0) >= 2)) return null;
  const m = mean(xs);
  return xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
}

const METRIC_KEYS = ["eval", "cost", "steps", "composite"];

// cand/base: { [model]: [{ task, eval, cost, steps, composite }] } (score.js perTaskScores rows).
// Returns { mean, n, ds, means } — ds/mean/n are composite, one entry per task; means carries the
// paired mean of every metric, so a delta line decomposes over exactly the same cells. null when the
// two sides share no scored task.
export function pairedTaskDeltas(cand, base) {
  const byTask = new Map(); // task -> { metric -> [delta per model] }
  for (const model of Object.keys(cand ?? {})) {
    const theirs = new Map((base?.[model] ?? []).map((t) => [t.task, t]));
    for (const c of cand[model] ?? []) {
      const b = theirs.get(c.task);
      if (c.composite == null || b?.composite == null) continue;
      const row = byTask.get(c.task) ?? byTask.set(c.task, Object.fromEntries(METRIC_KEYS.map((k) => [k, []]))).get(c.task);
      for (const k of METRIC_KEYS) if (c[k] != null && b[k] != null) row[k].push(c[k] - b[k]);
    }
  }
  if (!byTask.size) return null;
  const perTask = (k) => [...byTask.values()].filter((r) => r[k].length).map((r) => mean(r[k]));
  const ds = perTask("composite");
  const means = Object.fromEntries(METRIC_KEYS.map((k) => { const v = perTask(k); return [k, v.length ? mean(v) : null]; }));
  return { mean: means.composite, n: ds.length, ds, means };
}

// Φ(x), Abramowitz & Stegun 26.2.17 (|err| < 7.5e-8) — needed only for the exact df=1/2 quantiles.
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  const p = 1 - d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? p : 1 - p;
}

// How noisy is this validation suite, before any candidate exists? One eval of the seed holds several
// replicates per task; their spread predicts the SE of the paired delta between two evals of the SAME
// skill: sqrt(2 · Σ_t s²_t/R_t) / T (two evals, T tasks, models averaged). cells: one entry per model,
// each a list of tasks, each a list of per-replicate composites. Tasks with a single replicate carry no
// spread and are assumed as noisy as the average of the others; null when no task has two.
export function nullEffectSE(cells) {
  let total = 0, df = 0, count = 0;
  for (const tasks of cells) {
    const vs = tasks.map((reps) => ({ v: sampleVariance(reps), r: reps.length })).filter((x) => x.v != null);
    if (!vs.length) return null;
    count = Math.max(count, tasks.length);
    df += vs.reduce((s, x) => s + x.r - 1, 0);
    total += mean(vs.map((x) => x.v / x.r)) / tasks.length; // = Σ_t (s²_t/R_t) / T²
  }
  return count ? { se: Math.sqrt(2 * total) / cells.length, tasks: count, df } : null;
}

export function tMultiplier(z, df) {
  if (!(z > 0) || df == null || !Number.isFinite(df) || df < 1) return z;
  if (df >= 3) {
    // Abramowitz & Stegun 26.7.5: t quantile as an expansion around the normal quantile z.
    // Checked against tables: (z=1.5, df=8) → 1.669 (true 1.669); (z=1, df=3) → 1.197 (true 1.197).
    const z3 = z ** 3, z5 = z ** 5, z7 = z ** 7, z9 = z ** 9;
    return z
      + (z3 + z) / (4 * df)
      + (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2)
      + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3)
      + (79 * z9 + 776 * z7 + 1482 * z5 - 1920 * z3 - 945 * z) / (92160 * df ** 4);
  }
  // The expansion degrades below 3 df; both remaining integer cases have closed forms.
  const p = normCdf(z);
  if (df >= 2) return (2 * p - 1) * Math.sqrt(2 / (4 * p * (1 - p)));
  return Math.tan(Math.PI * (p - 0.5));
}

// own: { mean, n, ds }. prior: one { variance, df } per earlier comparison in the run.
export function pooledPaired(own, prior = []) {
  if (!own || !(own.n > 0)) return null;
  const earlier = (prior ?? []).filter((p) => p?.variance != null && p.df >= 1);
  const pooled = earlier.length >= MIN_PRIOR_COMPARISONS
    ? { variance: median(earlier.map((p) => p.variance)), df: earlier.reduce((s, p) => s + p.df, 0) }
    : null;
  const ownVar = sampleVariance(own.ds);
  const ownDf = ownVar == null ? 0 : own.n - 1;
  const df = ownDf + (pooled?.df ?? 0);
  const v = df >= 1 ? ((ownVar ?? 0) * ownDf + (pooled ? pooled.variance * pooled.df : 0)) / df : null;
  return { mean: own.mean, n: own.n, se: v != null ? Math.sqrt(v / own.n) : null, df: v != null ? df : null };
}
