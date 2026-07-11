# How the score works

Each run defines its own scoring formula over three measured metrics — `eval` (mean grader score,
0–1), `cost` (price-weighted tokens, in dollars), `steps` (tool calls) — and the briefing's
`# Scoring and the KEEP/REJECT gate` section states this run's actual formula. **The briefing is
authoritative** — a run may reweight these terms, skip seed-normalization, or drop metrics
entirely (when the briefing says a metric "does not count — ignore it", believe it). What follows
is the common DEFAULT:

`composite = eval − 0.10·(cost ÷ seed cost) − 0.02·(steps ÷ seed steps)`, averaged across the
run's eval models.

- Under the default weights **eval dominates — never trade correctness for cheapness**: +0.01
  eval ≈ a 10% cost cut ≈ a 50% steps cut, and cost/steps only decide anything once eval is
  (nearly) saturated. Under a different formula, re-derive this tradeoff from the briefing.
- **cost** is a price-weighted token sum × the eval model's per-token rate. Default weights:
  input ×1.0, cache-write ×1.25, cache-read ×0.1, **output ×5.0**. What the solver *writes* is
  ~5× dearer than what it reads, and cached re-reads are nearly free.
- **steps** counts the solver's tool calls — every file read, script run, and retry is one.

When cost/steps count, the big levers are on the output side: make the solver write less (a
procedure that reaches the answer directly, a script instead of code it must regenerate, an
answer template instead of trial-and-error formatting) and loop less.
