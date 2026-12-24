---
name: run-lifecycle
description: Launch, monitor, stop, resume, or extend a mutation run; check whether a run is happening right now; interpret run status and cost. Use BEFORE killing processes, restarting the dashboard, launching runs, or touching data stores.
---

# Run lifecycle — launching, watching, stopping, resuming

## Step 0, always: is a run happening?

```sh
node .claude/hooks/run-status.mjs
```

Run it FRESH at decision time — never reuse the SessionStart hook's verdict from the top of the
conversation (a snapshot from session open; runs start and finish after it). This probe is
read-only and subsecond (the SessionStart hook runs the same script unconditionally), so it is
safe to run even while a round is in flight — it is the exception to the mid-round no-shell rule,
not covered by it.

Three verdicts, and what each one changes about how you work:

- **ACTIVE** — a fresh **work lease** exists: the loop/test worker heartbeats `work_leases` every
  5s (TTL 30s), so a fresh lease means a worker is ADVANCING right now, possibly spending real
  tokens. Do NOT kill node processes, restart the dashboard, or delete anything under a data dir.
  Edits to `scripts/*.js` will NOT affect it (code was loaded at startup). The DB has a single
  writer — the loop; read freely, never write.
- **STALE** — `runs.status = 'running'` rows exist but no fresh lease. `finishRun` only settles
  the row when the loop ends cleanly, so a crashed/killed loop leaves `'running'` rows forever.
  This is NOT an active run — even if a loop-shaped PROCESS still exists (run-status prints its
  PID): a process without a lease is orphaned or wedged, not advancing; kill it by PID before
  resuming. Re-running the same launch command resumes the run (see Resume).
- **IDLE** — no worker live. NOT the same as "no run to continue": run-status prints each store's
  latest run (id, suite, status, rounds_target) — a finished/stopped run there resumes via its
  original launch command or `/api/control` `add`/`resume`.

Why you can't trust any single signal: the DB row is a claim, not a heartbeat; a process can
exist without advancing; the dashboard can be up with no loop; a loop can run with no dashboard.
The script cross-checks all of them (work leases + 'running' rows across every discovered store —
including `data/<name>/` multi-stores and the config.json `dataDir` — `/api/health` +
`/api/launches` on the dashboard port, and `node.exe` command lines as secondary evidence).

## Launching

Default is a **zero-spend dry run** (fakes); `--real` spends tokens:

```sh
# Dry end-to-end smoke of the demo (no tokens, ~seconds):
node run.mjs --suite clean-train --val clean-val --holdout clean-test --rounds 6 --replicates 4

# Real run (SPENDS TOKENS — gauge first, see Cost below):
node run.mjs --real --skill-dir <seed> --suite <train> --val <val> --holdout <test> \
  --model claude-haiku-4-5-20251001 --mutator-model claude-opus-4-8 \
  --replicates 5 --rounds 8 --data-dir ./runs/exp1
```

- A loop launch **auto-starts the dashboard** (or reuses one already on the port) — no separate
  `--serve` needed. `--no-serve` suppresses it.
- `--data-dir` isolates an experiment (own `mutator.db`, `genomes/`, `evals/`). Without it,
  everything accumulates in `./data`. The dashboard's store picker finds any `mutator.db` under
  the project root / `runs/*`.
- Suites resolve by `config.json` `suites` name **or** by path to a suite dir.
- **Three-way split is mandatory**: `--suite` (train, the mutator's evidence) and `--val`
  (validation — ranking + the KEEP/REJECT gate) are both required and must differ; test suites
  are never auto-run (dashboard "▶ Run test" only). The loop refuses to start otherwise.
- The eval model must have a rate in `config.json` `pricing.inputPerMTok` or the loop exits
  immediately (`assertModelPriced`).

**Cost of a real run** = per candidate: `#tasks × replicates × #models` build cells, every round,
plus one mutator-model call per round (`branching`/`population` multiply per-round cost by
width/children). Gauge a new suite with `--rounds 2 --replicates 3`, read per-cell tokens off the
dashboard, then scale.

**Solve phase (ON by default for `--real`)**: before round 0, the MUTATOR model solves every train
task once, bare (control condition, 1 replicate) — up to `--solve-attempts` (3) passes per
imperfect task, at mutator-model rates. If any task's best score stays below `--solve-min-score`
(0.7 — set it per suite) the run ABORTS with "mutator model is not capable enough" and
`runs.solve_status = 'aborted'`, before any seed-eval spend. `--no-solve` disables; the phase is
NOT part of the run id, so enabling it over an existing run resumes and tops up. Its transcripts
live under `<data-dir>/solve/<runId>/` and are never pruned (the mutator Reads them from every
briefing). Solve work is invisible to run metrics on purpose (no evaluations/cells rows).

## Run identity, resume, and the fork trap

The run id is a **deterministic hash** of {suite, holdout, sorted model set, replicates, weights,
seed hash, (nonce, non-default strategy/formula)} — see `deriveRunId` in `scripts/loop.js`.
Consequences:

- **Re-running the same command in the same data-dir RESUMES** that run: completed evaluations
  are content-addressed cache hits; a half-finished evaluation re-runs only its unfinished cells.
- **`RUN ABORTED … The environment failed, not the candidate`** (API down, usage limit, a grader exiting
  3): fix the cause, then re-run the same command. It continues the same round with the same candidate
  (attempt note `stopped by an outage`, `accepted` NULL). The solve phase stops the same way, using up no
  attempts.
- **A suite edited or the CLI updated mid-run** stops it too, but both are part of the run id: re-running
  forks a new run from the seed. To continue the old run, restore the suite or CLI version first. The same
  goes for repairing a broken grader by editing the suite.
- **Any identity change forks a new run** — including editing the seed skill (changes `seedHash`),
  adding a model, or changing replicates. If you "resume" and see round 0 re-evaluating the seed,
  you forked; diff your command/seed against the old run's `launch_json` (`runs` table).
- Want a fresh run with identical settings? `--run-nonce <anything-unique>` — don't perturb
  settings to force it.

## Stopping and extending — never kill mid-round if you can avoid it

The loop re-reads the run's round cap (`runs.rounds_target`) at every round boundary and its
concurrency override (`runs.concurrency_override`) before every evaluation, so the clean controls
are DB-side, via the dashboard server (both are also editable in the ⚙ all-settings drawer):

```sh
# Stop after the current round finishes (no process killed, nothing corrupted):
curl -X POST http://localhost:5210/api/control -H "content-type: application/json" \
  -d '{"action":"stop","runId":"<id>"}'
# Extend (also RESUMES a finished run — spawns a child loop if none is running):
  -d '{"action":"add","runId":"<id>","rounds":4}'
# Lower the cap by N (floored at the current round):
  -d '{"action":"remove","runId":"<id>","rounds":2}'
# Set the cap to an EXACT total (1-based display count, floored at rounds already run). Never spawns:
# a live loop picks it up at the next round boundary, a stopped run keeps it for resume:
  -d '{"action":"cap","runId":"<id>","rounds":10}'
# Concurrency override (1–32): a live loop applies it from the NEXT evaluation (never mid-eval);
# a stopped run applies it on resume. NULL until first set → the launch --concurrency/config value:
  -d '{"action":"concurrency","runId":"<id>","value":8}'
# Resume a stopped run toward its stored cap if rounds remain, else add one round (spends tokens):
  -d '{"action":"resume","runId":"<id>"}'
```

Killing the loop process instead is *recoverable* (resume re-runs unfinished cells) but wastes
the in-flight round and leaves a STALE `'running'` row. If you must kill: find the specific PID
(`node .claude/hooks/run-status.mjs` prints it) — **never** `taskkill /IM node.exe` (kills Claude
Code itself too).

## Watching a run

- Dashboard: `http://localhost:5210` — Home page shows the live round timeline; the store picker
  auto-jumps to a store with a running run.
- `/api/launches` — dashboard-spawned child runs with live output tails. All `/api/*` endpoints
  are localhost-only: reach them with shell curl/node — WebFetch CANNOT fetch localhost (it fails
  with "Invalid URL"; don't try it).
- Mutator transcript (live-streamed, survives timeouts): `<data-dir>/mutator-work/round-N/mutate.log`
  (stores predating the container layout: `round-N.mutate.log`).
- The exact briefing the mutator saw: `<data-dir>/.briefing.md`.
- DB queries: use the `db-and-artifacts` skill.

## Common mistakes (made repeatedly — check yourself)

1. **Assuming `status='running'` means running.** It survives crashes. Always cross-check with
   the process list (run-status does this).
2. **Killing all node processes** to "clean up". Kills Claude Code and any real run. PID-only.
3. **Restarting the dashboard while a loop is live.** `POST /api/restart` refuses for this
   reason; don't work around it by killing the port PID while a run is ACTIVE — a dashboard-spawned
   run dies with its parent's handle.
4. **Launching `--real` reflexively.** Dry mode exists precisely so mechanics can be verified for
   free. Real runs only when the user asked for one, after gauging cost.
5. **Editing the seed skill between sessions and expecting resume.** Seed hash is identity; the
   old run stays orphaned at 'complete'/'running' and a new id starts from round 0.
6. **`mutate timed out` REJECT notes** in the attempts table: the mutator went silent past the
   heartbeat (`mutateHeartbeatMs`, default 180s idle after an initial 600s grace). If rounds are
   dying this way on a legitimately slow suite, raise `--mutate-heartbeat-ms`, don't shrink the
   skill to compensate.
7. **A second writer.** Exactly one loop per store. The dashboard already enforces one launch at
   a time; don't start a CLI loop against a store a dashboard-spawned run is using. (Same suite in
   a DIFFERENT `--data-dir` is fine.)
8. **Holdout confusion.** `--holdout` is report-only (train-vs-holdout gap at the end). It never
   gates the search — don't "fix" that; it's deliberate (an optimized-against holdout is just a
   second training set).
