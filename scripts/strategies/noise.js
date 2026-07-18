// noise.js — the statistics behind the lenient gate's noise band (pipeline §2, POOLED July 2026).
// Pure functions only; gate.js consumes tMultiplier, loop.js consumes pooledPaired.
//
//   robustSigma(xs)   1.4826·MAD — a spread estimate a single blowup can't inflate. Per-task deltas
//                     are heavy-tailed (losses arrive as rare template-induced blowups, not uniform
//                     noise), and one blowup in an SD-based pool would widen every later round's
//                     band. Falls back to the sample SD when MAD collapses to 0 (majority-identical
//                     deltas, e.g. pure-exact-match suites where most tasks tie); null under 2 values.
//
//   tMultiplier(z, df)  the Student-t quantile at the same tail probability as z under the normal —
//                     the gate's SE multiplier. Low pooled df (early rounds) fattens the band
//                     automatically: leniency exactly reflecting how uncertain the noise estimate
//                     still is. As df accumulate it converges to z, so the band narrows to its TRUE
//                     width, never below it. df absent → z exactly (the legacy per-round-SE gate).
//
//   pooledPaired(own, prior)  combine a candidate's own paired deltas with the run's prior-round
//                     residual pool into the gate statistic {mean, n, se, df}. Each candidate's
//                     deltas are centered on their own mean before pooling, so its genuine effect
//                     drops out and only replicate spread accumulates. SE = σ̂/√n over the
//                     candidate's OWN pair count: pooling sharpens the noise ESTIMATE — it cannot
//                     shrink the candidate's actual sampling uncertainty (only more val tasks can).

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Φ(x), Abramowitz & Stegun 26.2.17 (|err| < 7.5e-8) — needed only for the exact df=1/2 quantiles.
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  const p = 1 - d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? p : 1 - p;
}

export function robustSigma(xs) {
  const n = xs?.length ?? 0;
  if (n < 2) return null;
  const med = median(xs);
  const mad = median(xs.map((x) => Math.abs(x - med)));
  if (mad > 0) return 1.4826 * mad;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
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

export function pooledPaired(own, prior) {
  if (!own || !(own.n > 0)) return null;
  // A single pair centers to exactly 0 — degenerate, contributes no spread information.
  const centered = own.n >= 2 ? own.ds.map((d) => d - own.mean) : [];
  const residuals = [...(prior?.residuals ?? []), ...centered];
  const df = (prior?.df ?? 0) + Math.max(0, own.n - 1);
  const sigma = df >= 1 ? robustSigma(residuals) : null;
  return {
    mean: own.mean,
    n: own.n,
    se: sigma != null ? sigma / Math.sqrt(own.n) : null,
    df: sigma != null ? df : null,
  };
}
