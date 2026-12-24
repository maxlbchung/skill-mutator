// The score formula (design v4 §4): a linear combination of the three raw per-genome means
// {eval, cost, steps}, each optionally divided by the seed's value for the same metric.
//
// The formula is a `{ terms: [{metric, coefficient, normalize}] }` tree — the shape the launch
// drawer's block builder assembles and the shape stored on the run row. `evalFormula` reduces it
// against `raw` and `ref`; `canonicalize` returns a stable string for `deriveRunId`; `proseFor`
// returns the human sentence the mutator briefing shows.
//
// Linear-only for v4: the reducer is a sum. Non-linear reducers (gates, lex order) are noted in the
// design doc and would land as an additional `type` discriminator on the formula object.

export const METRICS = ["eval", "cost", "steps"];
export const NORMALIZATIONS = ["none", "seed"];

// The linear reducer. Missing metrics drop out (a term whose metric never landed adds 0) — this
// matches today's composite(), which coerces null cost/steps to 0. A denom of 0 (or missing seed
// ref) falls back to 1 so an un-measured seed cost can't blow up into ±Infinity.
export function evalFormula(formula, raw, ref) {
  if (!formula || !Array.isArray(formula.terms)) return null;
  let s = 0;
  for (const t of formula.terms) {
    const v = raw?.[t.metric];
    if (v == null || !Number.isFinite(v)) continue;
    const denom = t.normalize === "seed" ? (ref?.[t.metric] || 1) : 1;
    s += Number(t.coefficient) * (Number(v) / denom);
  }
  return s;
}

// One metric's share of the composite, signed: what the briefing shows next to a raw score.
export function contribution(formula, metric, raw, ref) {
  return evalFormula({ terms: (formula?.terms ?? []).filter((t) => t.metric === metric) }, raw, ref);
}

// Which metrics the formula reads. Consumed by renderForAgent to filter score + delta lines to only
// the terms the score actually uses (a pure-eval formula shouldn't show cost/steps to the agent). A term
// weighted 0 is not read, even when the launcher's form still lists it.
export function activeMetrics(formula) {
  const s = new Set();
  for (const t of (formula?.terms ?? [])) if (METRICS.includes(t.metric) && Number(t.coefficient) !== 0) s.add(t.metric);
  return s;
}

// Stable string form used by deriveRunId. Terms sorted by (metric, normalize) so byte-order and
// user re-entry of the same formula shape hash to the same run id; coefficients rounded to 6
// decimals so numerical noise from the UI's number inputs doesn't fork ids.
export function canonicalize(formula) {
  const terms = [...(formula?.terms ?? [])]
    .filter((t) => METRICS.includes(t.metric) && NORMALIZATIONS.includes(t.normalize))
    .map((t) => ({ metric: t.metric, coefficient: Math.round(Number(t.coefficient) * 1e6) / 1e6, normalize: t.normalize }))
    .sort((a, b) => a.metric.localeCompare(b.metric) || a.normalize.localeCompare(b.normalize));
  return JSON.stringify({ terms });
}

// A minimal, actionable check surfaced at launch (server / CLI). Malformed submits show a red inline
// error rather than starting a doomed run; the launcher's Start button reads .ok.
export function validate(formula) {
  if (!formula || typeof formula !== "object") return { ok: false, error: "formula must be an object" };
  if (!Array.isArray(formula.terms) || !formula.terms.length) return { ok: false, error: "formula must have at least one term" };
  for (const t of formula.terms) {
    if (!METRICS.includes(t.metric)) return { ok: false, error: `unknown metric "${t.metric}"` };
    if (!NORMALIZATIONS.includes(t.normalize)) return { ok: false, error: `unknown normalize "${t.normalize}"` };
    if (typeof t.coefficient !== "number" && typeof t.coefficient !== "string") return { ok: false, error: "coefficient must be a number" };
    if (!Number.isFinite(Number(t.coefficient))) return { ok: false, error: "coefficient must be finite" };
  }
  const nonzero = formula.terms.some((t) => Number(t.coefficient) !== 0);
  if (!nonzero) return { ok: false, error: "at least one coefficient must be non-zero" };
  return { ok: true };
}

// The back-compat bridge: an untouched config.json (only the legacy score.wCost / score.wSteps)
// produces byte-identical numbers to today's composite(), so v4 with no --formula-json is a no-op.
export function defaultCompositeFrom(scoreCfg) {
  const wCost = Number(scoreCfg?.wCost ?? 0.1);
  const wSteps = Number(scoreCfg?.wSteps ?? 0.02);
  return {
    terms: [
      { metric: "eval",  coefficient:  1.0,     normalize: "none" },
      { metric: "cost",  coefficient: -wCost,   normalize: "seed" },
      { metric: "steps", coefficient: -wSteps,  normalize: "seed" },
    ],
  };
}

// Human sentence for the mutator briefing + the launcher's live preview. Prose only (no JSON) —
// avoids extra tokens for a natural-language reader without losing precision. Rounded to 4 decimals
// so the preview reads "0.10" not "0.09999999999999998".
export function proseFor(formula) {
  const parts = [];
  for (const t of (formula?.terms ?? [])) {
    if (!METRICS.includes(t.metric)) continue;
    const c = Number(t.coefficient);
    if (c === 0) continue;
    const abs = Math.abs(c);
    const sign = c > 0 ? (parts.length ? " + " : "") : (parts.length ? " − " : "−");
    // Coefficient literal: 1.0 is elided for clarity ("eval", not "1.00·eval"); otherwise 2-4 digits.
    const mag = abs === 1 ? "" : `${abs.toFixed(abs < 0.01 ? 4 : 2)}·`;
    const term = t.normalize === "seed" ? `(${t.metric} / seed ${t.metric})` : t.metric;
    parts.push(`${sign}${mag}${term}`);
  }
  return parts.length ? parts.join("") : "(empty formula)";
}

// The one-line priority sentence renderForAgent uses for the # Objective block, derived from the
// formula so the value-function prose and the scorer cannot drift.
//
//   maximizeSentence(default)   = "Maximize eval − 0.10·(cost / seed cost) − 0.02·(steps / seed steps)."
//   maximizeSentence(pure-eval) = "Maximize eval. cost and steps do not count — ignore them."
//
// The "do not count" tail names the DROPPED metrics so a `pure-eval` briefing explicitly instructs
// the agent to ignore cost/steps (the old hardcoded literals said the same).
export function maximizeSentence(formula) {
  const active = activeMetrics(formula);
  const dropped = METRICS.filter((m) => !active.has(m));
  const head = `Maximize ${proseFor(formula)}.`;
  if (!dropped.length) return head;
  const list = dropped.length === 1 ? dropped[0] : dropped.slice(0, -1).join(", ") + " and " + dropped[dropped.length - 1];
  return `${head} ${list} ${dropped.length === 1 ? "does" : "do"} not count — ignore ${dropped.length === 1 ? "it" : "them"}.`;
}
