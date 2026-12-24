---
name: babysit
description: Supervise a mutation run round-by-round — launch with a single round (or attach to the run already active), judge each completed round, extend one round at a time, stop when the mutator is stuck. Use whenever the user says to "babysit" a run. Bare /babysit attaches to the active or latest run; with arguments (seed/suites) it starts a new managed run.
---

# Babysit — buy one round at a time

Never commit a long run blind. Each round is purchased individually; between rounds you read the
evidence and decide continue / stop / escalate. You are the outer loop; the run is the inner one.

Before anything else, load the companion skills via the Skill tool: `run-lifecycle` (launch /
extend / stop mechanics, run-status verdicts, cost gauging) and `db-and-artifacts` (read-only DB
queries, artifact layout). This file only adds the babysitting protocol on top of them.

## Step 0 — pick a mode

```sh
node .claude/hooks/run-status.mjs
```

Run this FRESH, now, via Bash — NEVER reuse the SessionStart hook's verdict from the top of the
conversation: it is a snapshot from when the session opened, and runs start and finish after it.
This script is the one sanctioned status probe at any time (read-only DB + work-lease check + two
local HTTP GETs — the same thing the SessionStart hook already runs unconditionally); the
mid-round no-shell rule is about heavier commands, not this.

- **ACTIVE** → *attach*: do not launch anything (one loop per store). Supervise the run that
  exists: apply the per-round check below at each round boundary. You don't own its cap — if the
  stop rule fires, use the graceful `{"action":"stop"}` control (current round finishes, nothing
  is killed); otherwise let it run and evaluate as rounds land.
- **STALE, or IDLE with a latest-run line for the active store** → *resume incrementally*: an
  IDLE verdict is NOT "nothing to babysit" — run-status prints each store's newest run; a
  finished/stopped run there (matching the skill/benchmark under discussion) is the thing to
  supervise. Run the per-round check over the rounds that already exist (they count toward the
  stop rule), then extend by one round if warranted.
- **IDLE with no prior run to continue** → *launch a new managed run* — the launch spec comes
  from the new-run interview below; `--real` is spend and is never assumed.

## Step 1 — interview (one AskUserQuestion call, before any spend)

Always open with a single AskUserQuestion call whose questions match the mode. Every question
gets an automatic "Other" free-text option — treat whatever the user types there as authoritative
(raw CLI flags, odd thresholds, anything). Skip a question only if the user's invocation already
pinned that knob; skip the whole interview only if they pinned all of them.

**Existing run** (ACTIVE / STALE / finished) — 4 questions:

1. *Round cap* (header "Round cap"): the ceiling before checking back in even while healthy.
   Build the options from the run's actual state (rounds already run, current `rounds_target`) —
   e.g. current +2, 8 total (config default), 12 total, no ceiling (stop rule only).
2. *Plateau threshold* (header "Plateau"): how many consecutive fully-rejected rounds count as
   stuck. Options 3 (Recommended — the default), 2, 5. Mechanical failures never count.
3. *Test on stop* (header "Test on stop"): once babysitting ends, run the holdout test over the
   champion lineage? Yes (spends tokens; incremental — already-measured points skip), No
   (report only), or Decide at stop time.
4. *Check-in cadence* (header "Check-ins"): a one-liner after every round, or only at decision
   points (rejection streaks, stop, ceiling).

**Brand-new run** — 4 questions:

1. *Skill/benchmark* (header "Benchmark"): enumerate the choices AT ASK TIME from `config.json`
   `suites` + the `skills/<name>/` seed dirs — never hardcode a benchmark list here; it drifts.
   Present up to 4, with a recommendation when there's evidence for one (headroom, cost, known
   floors).
2. *Suite size* (header "Suite size"): the size tiers that actually exist for the offered
   benchmarks (e.g. small/lite vs medium/full per the suite names in config.json). Map the answer
   to the chosen benchmark's real train/val/test suite names; if the combo doesn't exist, say so
   and use the nearest.
3. *Strategy* (header "Strategy"): from the registry in `scripts/strategies/index.js` — currently
   greedy (Recommended default: one candidate/round, trains every round), branching (`width`
   siblings/round — multiplies per-round cost), population (`pool`/`children` + crossover — most
   exploratory, most expensive). Re-read the registry if it may have changed.
4. *Settings* (header "Settings"): presets, with Other as the power-user escape hatch. Read
   config.json at ask time and put its current models/replicates in the descriptions. Presets:
   **Config defaults, real** (`--real`, config models/replicates/concurrency); **Cheap gauge**
   (`--real --replicates 3` — scale check before committing); **Dry rehearsal** (fakes, $0,
   mechanics only). Anything typed into Other is passed through as launch flags — sanity-check
   them (flag exists, model priced in config `pricing`) before spending.

New runs use the supervision defaults (cap 8, plateau 3, test-on-stop decided at stop time)
unless the user's Other text says otherwise.

## Launching (new managed run)

Launch with a cap of ONE mutation round, in the background (Bash `run_in_background: true` — the
exit notification IS the round boundary; no polling, no sleep loops):

```sh
node run.mjs --real --skill-dir <seed> --suite <train> --val <val> --holdout <test> --rounds 1
```

- `--rounds N` = N mutation rounds; the seed eval is round 0 (displayed as round 1 in the UI).
- The solve phase (on by default for `--real`) may refuse the run (`runs.solve_status =
  'aborted'`, before seed-eval spend). That's a verdict about the suite, not a bug — report it
  and stop.
- After round 1 completes, report the observed per-round cost (tokens off the dashboard / cells
  table) so the user can veto scale before round 2.

## While a round is in flight

- **No concurrent shell commands during a live `--real` round** — they have stalled real runs
  before. Monitor with the Read tool only: `<data-dir>/mutator-work/round-N/mutate.log` (highest
  N = current round) and the run's log/WAL. Liveness = those files ADVANCING, not a process
  existing.
- Post-mutate dead-air of several minutes is usually the slow child-exit handoff (600s grace),
  not a stall. Tell them apart by the mutate.log tail: summary JSON = completed/slow; a 2-line
  header only = real silent timeout.
- The dashboard API (`/api/health`, `/api/launches`, `/api/control`) is reachable ONLY from a
  local shell (curl / node). WebFetch cannot fetch localhost — it fails with "Invalid URL"; never
  try it. If run state is genuinely unknown mid-round, `node .claude/hooks/run-status.mjs` is the
  one sanctioned shell probe (see Step 0); everything else waits for the round boundary.
- Shell queries are safe again once the loop process has exited (your background launch notifies
  you; for attached runs, re-check run-status only at round boundaries).

## The per-round check (run after every completed round)

1. **The verdict row**: `SELECT round, sequence, accepted, note, d_composite, summary FROM
   attempts WHERE run_id='<id>' ORDER BY round, sequence` (query.mjs, read-only). Greedy = one
   attempt per round; branching/population = a round is "rejected" only if every sibling was.
   Read the `verdict` in the note: a kept TIE is within noise and is not progress.
2. **Round-1 sanity** (first check only): seed eval `status='complete'` (not `'partial'` ⚠);
   scores non-degenerate — all-zero suggests a harness/suite problem, all-perfect means no
   headroom for the mutator to show anything. Either one → stop and report, don't extend.
3. **Mechanical vs substantive rejection**: `mutate timed out` notes, `'partial'` evals, 0-token
   cells with NTSTATUS codes (commit exhaustion) are infrastructure failures — handle per
   run-lifecycle (heartbeat, retry, resume) and do NOT count them toward the stop rule.
4. **Is the mutator engaged?** Read `<data-dir>/mutator-work/round-N/mutate.log` and the round
   diff (`history/round-N.diff` staged in the container; genomes diff otherwise). Engaged looks
   like: cites specific tasks/failures from the evidence, the diff targets them, rejections are
   near-misses. Stuck looks like: generic rewording, the same defect recurring across diffs,
   edits untethered from any named failure, val flat or declining.
5. Note: a REJECTED round normally has no train eval (val gates first; train is deferred to kept
   candidates) — greedy is the exception (trains every round). Judge rejected rounds on their
   val score; a null train score is not missing data.

Post the user one line per round: `round N: accepted/rejected, val Δ, one-phrase reason`.

## Continue / stop

- **Extend one more round** if the round was accepted, or rejected but the mutator is engaged
  (per check 4) and the suite has headroom.
- **Stop** when BOTH hold: (a) the plateau threshold from the interview (default 3) of
  consecutive rounds with no accepted candidate, and (b) the transcripts/diffs show no
  understanding and no plausible path — same failure mode recurring, edits not tied to evidence.
  Stopping = simply don't extend; the run is already at its cap, nothing to kill.
- Also pause and check in with the user on: a solve abort, repeated infrastructure failures, or
  reaching the interview's round cap (default: 8 total mutation rounds) even while healthy.
- **On stop, if the user opted into test-on-stop** (or chose "decide at stop time" and now says
  yes): `node run.mjs --test-run <runId> --suite <test-suite>` — evaluates the champion lineage
  on the holdout, incrementally (already-measured points skip), report-only. Same single-writer
  rule: only when no loop is live.
- Final report: round-by-round trajectory (WIN / TIE / rejected + val/composite), champion vs seed (the
  loop prints the paired gain ± SE at the end; it is selected on validation, so call it optimistic),
  holdout gap if measured, total cost, and a verdict — stuck (with the recurring defect named),
  plateaued, or still climbing.

## Extending by one round (mechanics, verified against loop.js/server.js)

The loop's cap each iteration is `runs.rounds_target ?? --rounds` — the DB cap wins once set.

- **Primary** (CLI-managed run, `rounds_target` never set): re-run the IDENTICAL launch command
  with `--rounds N+1`, in the background. The round cap is not part of run identity, so this
  resumes the same run — completed evaluations are cache hits and exactly one new round runs.
- **If `rounds_target` is set** (any dashboard cap/add ever touched it), the CLI flag is ignored;
  use the control API instead: `POST http://localhost:<port>/api/control` with
  `{"action":"add","runId":"<id>","rounds":1}` — raises the cap monotonically AND spawns the
  resume child itself when no loop is live (after a zero-spend identity probe). Units differ:
  `add` is a plain increment; `cap` takes the 1-based display total (mutation rounds + 1).
- **Never edit the seed skill or protocol files mid-babysit** — byte edits change run identity;
  the resume forks to a fresh run id and re-buys the eval cache.
- If a "resume" starts re-evaluating the seed at round 0, you forked. Stop and diff your command
  against the run's `launch_json` before spending further.
