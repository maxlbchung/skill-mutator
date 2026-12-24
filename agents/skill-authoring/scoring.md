# How the score works

Each run defines its own formula over three metrics, and the briefing's `# Scoring and the
KEEP/REJECT gate` section states it. **The briefing is authoritative** — a run may reweight,
renormalize, or drop any term. The coefficients set the tradeoff: use them to judge whether an
eval gain is worth extra cost or steps.

- **eval** — mean grader score, 0–1. When it has no room left to rise, cost and steps are the
  only way to raise the composite.
- **cost** — price-weighted tokens × the eval model's rate. Default weights: input ×1.0,
  cache-write ×1.25, cache-read ×0.1, **output ×5.0**. The prompt is written to the cache once and
  read back on every later step, so nothing in SKILL.md is free: a 2,000-token body over 10 steps
  costs 2,000 × 1.25 + 2,000 × 0.1 × 10 = 4,500 input-equivalents, the same as 900 output tokens.
  A line that saves the solver one wasted step or a page of reasoning still pays for itself easily.
- **steps** — the solver's tool calls. Every file read, script run, and retry is one.

To cut cost and steps, make the solver write less and loop less.

## Train vs validation

When the gate runs on a held-out validation suite, the train tasks are your evidence and
validation is the verdict. Watch the two move together: train improving while validation drops
suggests overfitting — the change encoded these training tasks (memorized answers,
task-specific constants, exact-input rules) rather than a method that transfers — but only when
both moves are larger than noise. An attempt labelled TIE, or a one-task swing over two
replicates, says nothing either way. When both clearly drop, the change simply hurt; the
attempt's evidence shows where.
