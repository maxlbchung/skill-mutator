# skill-mutator

## Run the site

```sh
node run.mjs --serve
```

Starts the dashboard at **http://localhost:5210** (a zero-dep server over `mutator.db`). Add a loop to
watch it work live, or run it bare to browse an existing run:

```sh
# Dashboard + a zero-spend dry run of the demo (no tokens):
node run.mjs --serve --suite clean-train --holdout clean-test

# Just the dashboard over whatever runs already exist:
node run.mjs --serve
```

See [The dashboard](#the-dashboard) for the four pages and [Run it — one command](#run-it--one-command)
for the full launcher.

---

Improves a skill by evolving it against a task suite. A single agent makes one change at a time; each
change is evaluated and **kept only if it raises a composite score**, otherwise discarded. It's a
greedy hill-climb with a memory of every attempt.

```
round 0 : evaluate the seed skill (its cost/steps set the score's normalization reference)
round r : ONE agent — seeing the full change history — makes ONE change -> a candidate skill
          -> reject if it breaks a reference (cheap, no eval)
          -> else evaluate it and compute the composite score
          -> KEEP iff the composite improved; else REJECT (log the negative delta, discard the change)
          -> the next round mutates the LAST KEPT skill again
```

The **composite score** ranks skills by what you care about, in priority order:

```
score = eval  −  wCost·(cost / seedCost)  −  wSteps·(steps / seedSteps)
        ^^^^ most important      ^^^^ 2nd              ^^^^ least
```

`eval` (mean per-cell score) dominates; `cost` is the second pressure; `steps` the least. Cost and
steps are normalized to the seed, so the weights (`wCost` ≫ `wSteps`, both small) keep eval in charge.

## Self-contained (design v2)

The mutator is **self-contained** — it no longer drives skill-eval at runtime. It owns a lean,
**stateless** copy of skill-eval's evaluation core (`scripts/eval/`), a **single SQLite database**
(`mutator.db`) holding eval results + change history + genome lineage, a **mutator-native dashboard**,
and a **swappable sandbox** around the agents that run untrusted code. The canonical skill-eval stays
pristine; we copy mechanics and re-sync them by hand (see `scripts/eval/RESYNC.md`). Full rationale:
[`mutation-design-v2.md`](./mutation-design-v2.md).

```
scripts/eval/        a STATELESS fork of skill-eval's cell-running core: evaluate(skill, suite) -> cells[]
scripts/db.js        ONE SQLite store: runs · attempts (history) · evaluations · cells · tests · genomes
scripts/server.js    the dashboard server (live tree/timeline + drill-down) over mutator.db
scripts/sandbox/     a swappable launcher: "none" (bare process) | "omnigent" (Omnibox wrap)
```

## Layout

```
run.mjs                 single-command launcher (wires env, picks fakes/real, --serve, runs the loop)
config.json             merged: mutator knobs + pricing/maxTurns/concurrency + sandbox block
scripts/
  config.js             paths (mutator.db, genomes/, evals/) + the merged config + pricing validation
  db.js                 the unified SQLite store (single writer = the serial loop)
  score.js              the composite score (eval / cost / steps) over a genome evaluation's skill cells
  genome.js             content-addressed immutable genome store (hashTree(genome) == skillHash)
  mutate.js             the single-agent mutate call (routed through the sandbox launcher)
  critic.js             deterministic reference-integrity guard (pre-eval, no LLM)
  loop.js               the hill-climb driver (entry point): evaluate -> db -> score -> attempts
  server.js             the dashboard server (zero-dep HTTP + JSON API over mutator.db)
  eval/                 the stateless evaluation core (a fork of skill-eval's mechanics — see RESYNC.md)
    evaluate.js         stateless orchestrator: run ONE skill against ONE suite -> RETURN cells[]
    supervisor.js stream-metrics.js prompts.js suite.js   (copied verbatim from skill-eval)
    snapshot.js         hashTree/copyTree/skillExclude (PARITY linchpin — genome hash == skillHash)
    cells.js cost.js    cell enumeration + cost/score helpers
    scheduler.js runner.js   build concurrency pump + grader spawn (DB writes stripped -> onCell)
  sandbox/
    index.js            picks the launcher from config.sandbox
    none.js omnibox.js  "none" (bare process) | "omnigent" (Omnibox wrap)
  webpages/             the dashboard SPA (4 pages: Home · Round Analysis · Lineage · History)
    app.js index.html app.css   shell: nav + skill/run pickers + hash router + live poll
    lib/                  util.js (dom/fmt/api/router) · charts.js (dropdown/scatter/clip) · components.js
    pages/                home.js · run.js · lineage.js · history.js
fakes/
  fake-claude.mjs       zero-spend build stand-in (eval from rules; cost ~ skill size; steps ~ #rules)
  fake-mutator.mjs      zero-spend mutator stand-in (scripted improving then regressing changes)
agents/
  claude-mutator.mjs    the REAL mutator: drives `claude -p` for the single-change contract
demo/
  seed-skill-clean/     the seed skill (SKILL.md + rules.json + examples.md)
  suites/clean-{train,test}/  a CSV-normalization suite + a disjoint hold-out (deterministic grader)
```

## Run it — one command

`run.mjs` wires the env seams for you. Default is a **zero-spend dry run** with the fakes; add `--real`
to spend tokens.

```sh
# Dry run of the demo (no tokens):
node run.mjs --suite clean-train --holdout clean-test --rounds 6 --replicates 4

# Same, with the live dashboard up while it runs (and after):
node run.mjs --serve --suite clean-train --holdout clean-test

# Just the dashboard over an existing run (no loop):
node run.mjs --serve

# A real run on your own skill (spends tokens):
node run.mjs --real --skill-dir <your-skill> --suite <suite> --holdout <holdout-suite> \
  --model claude-haiku-4-5-20251001 --mutator-model claude-opus-4-8 \
  --replicates 5 --rounds 8 --data-dir ./runs/exp1
```

`--real` uses the real `claude` to build cells and `agents/claude-mutator.mjs` to make edits. Everything
after the launcher flags passes through to the loop. Re-running **resumes** — the run, history, and
genome lineage all live in `mutator.db`; the incumbent is the last kept skill; already-evaluated
genomes are reused (content-addressed) and a crash mid-evaluation re-runs only the unfinished cells.

Launcher flags: `--real` (default off → fakes), `--serve` (start the dashboard), `--sandbox
none|omnigent` (default `none`), `--data-dir <dir>` (default `./data`; a fresh dir isolates an
experiment — the DB accumulates many runs otherwise). Any env seam you set yourself overrides the launcher.

## The dashboard

`--serve` starts a zero-dep server (default `http://localhost:5210`) serving a four-page SPA. A nav
**skill picker** scopes everything to one seed skill (the `name` in its `SKILL.md`); a **run picker**
selects which run of that skill. Liveness is poll-the-DB (~1s).

The dashboard serves one `mutator.db` at a time, but a run can live in any `--data-dir`. The server
discovers every `mutator.db` under the project (`data/`, the root, `runs/*`, and the configured
data-dir) and a nav **store picker** (shown when more than one exists) switches which one is served — so
a run started in a different `--data-dir` is one click away. On load the dashboard auto-jumps to a store
with a **running** run, so an in-progress run shows up even if you launched it elsewhere.

- **Home** — pick the skill, **launch a run by hand** (a drawer form over `run.mjs`: seed / suite /
  holdout / model / replicates / rounds — starts a real run), and watch the current
  run's **timeline of round nodes** (per-stage progress mutation → critic → build → grading → score)
  + the **optimization curve**, live. Click a node → its drawer; a button opens the detailed view.
- **Round Analysis** — one round on a chosen split (train / holdout): the **mutation** (summary +
  reasoning + the actual file **diff vs its parent**), the score & verdict vs the incumbent, **round
  vs seed-baseline** comparison bars, the per-test grid, the task×replicate cell grid (drill into a
  cell's build stream / grader result / error log), and a metric scatter over the round's cells.
- **Lineage** — the champion→seed **ASCII chain** beside an interactive, drag/zoom, collapsible
  **genome tree** (kept genomes on the trunk, rejected/failed candidates as branches). Click a hash to
  jump to its node or open it in Round Analysis.
- **History** — the iteration chart: a run is a regime (its own panel + y-axis), the X axis is the
  round, train vs holdout are the two conditions. Controls for type / metric / stats, zoom/pan, and
  click-a-point → open that round in Round Analysis.

## Settings — how to choose

From `config.json`, overridable per run with the matching flag.

| Setting | Flag | What it does | How to pick |
|---|---|---|---|
| build model | `--model` | the model the **skill is tested against** | optimize for the model you care about; weaker models (haiku) show bigger skill effects and cost least → best for development |
| mutator model | `--mutator-model` | the agent that **edits** the skill and reads the history | use the most capable (`claude-opus-4-8`) |
| `replicates` | `--replicates` | repeats per cell (averages model noise) | the cost↔confidence dial; more → steadier scores, fewer wrong keep/reject calls, linearly more spend. Start 3–5. |
| `rounds` | `--rounds` | how many change attempts | each round is one agent change + one evaluation; the loop just rejects non-improvements, so extra rounds explore more |
| `sandbox` | `--sandbox` | isolation around every agent spawn | `none` (default) for skills/suites you authored and trust; `omnigent` (Omnibox, needs WSL2 on Windows) for untrusted code or a provable "never touched the test data" guarantee |
| `score.wCost` | — | weight on cost (relative to the seed's cost) | bigger = more pressure to make the skill cheaper. 0.1 ≈ "a 50% cost cut is worth +0.05 eval" |
| `score.wSteps` | — | weight on step count | keep ≪ wCost; a minor tie-breaker |
| `score.minImprovement` | — | how much the composite must rise to KEEP a change | your noise guard — raise it above run-to-run wobble so lucky noise can't get kept (or raise `replicates` to shrink the wobble) |

`--holdout` (optional) is **report only**: after the run, the champion is evaluated on the disjoint
hold-out suite and the train-vs-hold-out eval-improvement gap is printed. It never gates or steers the
search — a held-out set you optimize against just becomes a second training set. A wide gap is your
signal that the suite is too narrow / the gain didn't transfer.

**Cost.** v2 runs **skill cells only** by default (`#tasks × replicates` per candidate, no control),
plus one mutator-agent call per round. The hold-out costs a couple of extra evaluations at the end. To
gauge spend, do a first real run at `--rounds 2 --replicates 3`, read the per-cell token counts off the
dashboard, then scale up.

## What the agent sees each round

The mutator agent is handed a briefing (rendered from the `attempts` table, **scoped to its own run**):
the objective and weights, the incumbent's current eval/cost/steps/composite, and **every prior
attempt** — what changed, the reasoning, the per-metric deltas, and KEPT/REJECTED. It never sees the
database itself (a one-way, orchestrator-curated projection — a contamination boundary). It makes one
change and returns `{summary, reasoning}`, both recorded in the history.

## Platform

This is a **Windows-only research tool** (cross-OS is a non-goal). The standing mode (`sandbox: "none"`)
runs natively on Windows; the optional `omnigent` mode runs the app inside WSL2 (Omnibox's isolation is
Linux-native). One documented environment beats three half-tested ones.
