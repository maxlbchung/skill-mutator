# Pipeline ideas from SkillOpt — the evidence pipeline, the measurement discipline it lacks, and the meta skill

Notes from reading the SkillOpt paper (arXiv 2605.23904) and code (`github.com/microsoft/SkillOpt`,
esp. `skillopt/engine/trainer.py` and `skillopt/prompts/`), July 2026. SkillOpt is the closest
published system to this project: a frozen target model, a natural-language skill document, an
optimizer model proposing bounded edits, a held-out validation gate, and a quarantined test split.
Three things are worth recording: **what they built well** (the evidence pipeline), **what they
didn't build** (statistical discipline around the gate), and **one idea we have no equivalent of**
(the meta skill).

Context: this doc assumes the 3-way split direction (train = mutator evidence, validation = gate,
test = user-facing score). SkillOpt independently validates that structure — splits D_tr/D_sel/D_test
("the training split supplies experience, the selection split gates updates, and the test split is
used only for final reporting"), default ratio 2:1:7, fixed-seed assignment, test evaluated exactly
once at the end. Their optimizer sees full train detail, validation **scalars** (score-before/after
pairs on rejection — confirmed in `trainer.py`'s buffer entries, not verdict-only as their project
page implies), and never anything from test.

## 1. Their contribution: the evidence pipeline

What SkillOpt's mutation step receives is substantially richer than our briefing, and this is the
part worth stealing.

- **Full-trajectory evidence, not score aggregates.** Rollout batches capture messages, tool calls,
  observations, verifier feedback, task metadata, and final scores — the optimizer sees *how* a
  rollout failed, not just that test X scored 0.4. Our briefing's failure-evidence block
  (`loop.js` `buildBriefing`) shows per-task/per-test means only, even though our eval cells already
  write full build transcripts to disk. Cheap upgrade: excerpt the worst-scoring rollout per failing
  task into the briefing (truncated), sourced from the train eval.

- **Success/failure stratification.** Rollouts are split into failure and success minibatches
  (default size 8) with *separate analyst prompts* (`analyst_error.md` / `analyst_success.md`):
  failures propose corrections, successes propose preservation — "so edits correct recurring errors
  while preserving working behavior." Our briefing only shows what's broken (tests with mean
  < 0.999), so the mutator has no model of which skill sections are load-bearing and may "clean up"
  text that quietly carries passing tasks. A short "these tasks pass, via these tests" block is the
  same data we already aggregate, unfiltered.

- **Bounded edits as a textual learning rate.** Proposed edits from all minibatches are merged,
  ranked by expected utility, and clipped to the top L_t — "preventing useful rules from being
  overwritten by broad rewrites." Same instinct as our "make ONE focused change" instruction, but
  enforced structurally (a budget over add/delete/replace operations) rather than by prompt.

- **A rejected-edit buffer with score deltas.** On rejection the buffer records the edits tried,
  `score_before`, `score_after`, and observed failure patterns; later reflection calls receive it.
  Functionally our change-history REJECTED entries — with the notable confirmation that showing the
  mutator the *validation scalar delta* (magnitude + direction, never per-task detail) is what a
  working published system does. Matches the boundary we settled on: validation gives *how much*,
  never *where*.

## 2. What they didn't build: measurement discipline around the gate

SkillOpt treats eval scores as measurements when they are noisy samples, and treats a merged edit
batch as atomic when it is a set of independent hypotheses. Every improvement below is a candidate
feature for our loop — and none of them exists in SkillOpt.

- **Paired-delta gating.** Their gate is a strict `>` on aggregate selection score — 10% of tasks,
  stochastic rollouts, no threshold, no replicate-awareness, incumbent score never re-measured.
  Winner's curse by construction. Fix: compare *paired per-task deltas* (same tasks → task
  difficulty cancels), and calibrate the acceptance threshold from observed replicate variance
  (our `minImprovement`, but derived from noise rather than hand-set). Periodically re-roll the
  incumbent so a lucky measurement doesn't fossilize.

- **Credit assignment inside a rejected batch.** One bad edit in a merged patch of L_t kills the
  whole step, and *which* edit hurt is never learned (their ranking is prior, never corrected by
  measurement). Fix: on rejection, bisect the ranked edit pool — gate halves separately (log-factor
  extra evals), salvage good edits, and record "edit #3 caused the drop" instead of collective
  blame. For us: mostly relevant to `branching`/`population` strategies where a round produces
  multiple candidate edits.

- **Run-global rejection memory.** Their buffer resets every epoch (`reset ℬ←[]`), so a rejected
  edit can be re-proposed next epoch; only the lossy meta-skill summary carries the lesson forward.
  Our change history is already run-global with diffs — keep that; it's a place our design is ahead.

- **Debiased checkpoint selection.** Their `best_skill` is argmax over noisy selection scores — the
  max of noisy draws is upward-biased, so they may test (honestly) the wrong skill. Fix: before the
  final test eval, re-run the top-k checkpoints on validation with fresh replicates and pick by the
  re-measurement (or lower confidence bound).

- **Productive tie handling + a cost axis.** They reject ties, which are *common* with hard
  pass/fail scores on small splits — throwing away plateau rounds that could compress or cheapen
  the skill. Fix: accept ties that strictly improve a secondary criterion (cost, steps, skill
  length). Their gate has no efficiency term at all; our composite already has cost/steps — keep it.

- **Split rotation at epoch boundaries.** Their split is fixed (seed 42) and the selection set is
  queried every step forever — adaptive overfit only accumulates. Fix: re-partition train∪validation
  at epoch boundaries (test stays frozen), paying one incumbent re-eval to re-baseline. Their 2:1:7
  ratio is also paper-shaped (70% test for tight CIs); deployed, mass belongs in train + validation.

- **Variance-weighted rollout allocation.** Their minibatches sample the train pool uniformly, so
  stable successes and hopeless failures cost the same as boundary tasks (pass *sometimes*), which
  is where both the learning signal and the gate variance live. Fix: allocate replicates by observed
  per-task variance (bandit-style).

- **Search topology beyond greedy.** Single lineage, strict-improvement gate, no branching or
  population — a plateau ends progress unless the optimizer proposes its way off. Our v4 strategy
  registry (branching/crossover/population) is a strict generalization of their loop; nothing to
  import here, but their evidence pipeline plugged into our topologies is the combined system
  neither has.

## 3. The meta skill: optimizer-side memory we don't have

Distinct from the rejected-edit buffer and from our change history. At each epoch boundary,
SkillOpt re-runs the same train items under the previous epoch's skill and the current one, groups
outcomes into **improvements / regressions / persistent failures / stable successes**, and distills
a summary of *which edit patterns helped, which were rejected, and which failures persisted* into a
"meta skill" — prepended to future **optimizer** prompts, never deployed with the target model.
(A related "slow update" writes a longitudinal guidance block into a protected field of the deployed
skill itself, gate-validated like any edit.)

Why it's different from what we have: our change history is a *log of edits tried* (raw, per-attempt,
with diffs); the meta skill is *lessons about what kinds of edits work on this suite* (distilled,
cross-round). The log grows and gets truncated (`DIFF_ATTEMPTS`); the lessons compound. It matters
more for us, not less, once strategies go parallel — branching/population runs have no cross-branch
memory at all, and a distilled "on this suite, task-specific advice gets rejected; structural
reorganizations get kept" is exactly what every branch should inherit.

Sketch for our loop: a periodic distillation step (every K rounds, or at strategy-level boundaries)
where an agent reads the full attempt history and writes/updates a `meta.md` kept **outside the
genome** (never evaluated, never deployed, never in the skill hash) and prepended to the mutator
briefing. Cost: one cheap agent call per K rounds. Risk: a wrong distilled lesson persists and
biases all future mutation — mitigate by re-distilling from scratch (from the log, which we keep in
full in the DB) rather than incrementally editing the summary.

## Priority

1. **Success evidence + transcript excerpts in the briefing** (§1) — cheap, data already on disk,
   directly attacks the regression problem. **DONE (July 2026)**: briefing lists passing tasks with
   their tests ("load-bearing — preserve"), and the worst rollout per failing task is excerpted into
   a new `excerpts` DB table at eval-end (before cell pruning) and rendered for the worst 3 tasks
   (`scripts/eval/excerpt.js`, `loop.js failureEvidence/renderForAgent`).
2. **Paired-delta gating with a noise-calibrated threshold** (§2) — everything downstream (history
   quality, champion choice) inherits its accuracy from what the gate actually learned. **DONE**:
   `score.js perTaskScores` + `loop.js pairedVsIncumbent` compute paired per-task composite deltas;
   greedy/branching gate via `strategies/gate.js` (the standalone crossover strategy was removed
   July 2026; population's per-child crossover remains) (`score.gateZ`, default 1.0;
   `--gate-z 0` restores the raw gate). July 2026: the gate was flipped LENIENT — originally keep
   required clearing `max(minImprovement, gateZ·SE)` (strict ratchet); now keep requires only
   `> minImprovement − gateZ·SE`, i.e. statistical ties are kept and only decisive losses rejected,
   trading monotonicity for plateau drift. July 2026 (later): the noise estimate was POOLED — SE now
   comes from a robust (MAD, blowup-resistant) estimate over ALL prior rounds' paired deltas, each
   round centered on its own mean (`loop.js valNoisePool` + `strategies/noise.js`), and the
   multiplier is the Student-t quantile for `gateZ` at the pooled df instead of `gateZ` itself: the
   band starts wide (few df → fat tails → extra-lenient exploration) and converges to `gateZ·SE` as
   rounds accumulate. The pool is rebuilt from the DB each round (no incremental state — a resume
   reconstructs it identically; only complete val evals under the current cache fingerprint enter).
   Incumbent re-rolling is NOT implemented (evals are cached by identity; would need a
   force-fresh-eval seam). **December 2026:** the MAD estimate is gone (most tasks tie exactly, so it
   collapsed toward 0 and, in simulation, rejected about 40% of no-effect edits). SE now uses the sample variance of
   the candidate's own deltas, pooled with the median earlier variance once there are 3; verdicts are
   WIN / TIE (kept) / LOSS; a candidate decisively worse than the best kept skill is rejected; and the
   champion is the best kept skill on validation, no longer the last one kept.
3. **Meta skill** (§3) — small, high leverage, and the enabler for parallel strategies.
   **DONE**: every `metaSkillEvery` rounds (`--meta-skill-every`, default off) the mutator-model agent
   rebuilds the FULL attempt log (from scratch, per the fossilization mitigation) into
   `runs.meta_md`, prepended to every briefing (`scripts/meta-skill.js`, `meta` subcommand in both
   mutator bins). Renamed away from "distill" wording — "distillation" now names the solve-phase
   method (the mutator solving train tasks and encoding its method into the skill).
4. The rest of §2 as the loop matures (tie handling and top-k re-validation first; rotation and
   bandit allocation only matter at high round counts). — not started.
