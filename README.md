# skill-mutator

Improves a skill by **driving the [skill-eval](../Skills/skill-eval) tester as a tool**. A single
agent makes one change at a time; each change is evaluated and **kept only if it raises a composite
score**, otherwise discarded. It's a greedy hill-climb with a memory of every attempt.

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

This is a **separate system** from skill-eval — skill-eval is an unmodified dependency the mutator
invokes; all mutator code, state, and demo assets live here.

## How it relates to skill-eval

`scripts/skill-eval.js` is the **single coupling point** — it imports skill-eval's public functions
and re-exports them; everything else imports from that adapter. skill-eval is located via
`SKILL_EVAL_HOME` (default: the sibling checkout `../Skills/skill-eval`). The mutator owns its own
state — genomes (`<DATA_DIR>/genomes/<hash>/`) and the change history (`<DATA_DIR>/history.json`).
skill-eval owns the eval artifacts (sessions + `index.db`). Both live under `SKILL_EVAL_DATA_DIR`.

## Layout

```
run.mjs                 single-command launcher (wires env, picks fakes/real, runs the loop)
config.json             defaults: model, mutator model, replicates, rounds, score weights, suites
scripts/
  skill-eval.js         the ONLY import of skill-eval (the tool); re-exports its public API
  genome.js             content-addressed immutable genome store (hashTree(genome) == skill_hash)
  eval.js               run ONE genome through skill-eval's pipeline + completeSessionFor (resume)
  score.js              the composite score (eval / cost / steps) over a genome's skill cells
  history.js            the change history (history.json) + the briefing rendered for the agent
  mutate.js             the single-agent mutate call (SKILL_EVAL_MUTATOR_BIN)
  critic.js             deterministic reference-integrity guard (pre-eval, no LLM)
  loop.js               the hill-climb driver (entry point)
fakes/
  fake-claude.mjs       zero-spend build stand-in (eval from rules; cost ~ skill size; steps ~ #rules)
  fake-mutator.mjs      zero-spend mutator stand-in (scripted improving then regressing changes)
  claude-mutator.mjs    the REAL mutator: drives `claude -p` for the single-change contract
demo/
  seed-skill-clean/     the seed skill (SKILL.md + rules.json + examples.md)
  suites/clean-{train,test}/  a CSV-normalization suite + a disjoint hold-out (deterministic grader)
  make-fixtures.mjs     regenerates the suite fixtures
```

## Run it — one command

`run.mjs` wires the env seams for you. Default is a **zero-spend dry run** with the fakes; add `--real`
to spend tokens.

```sh
# Dry run of the demo (no tokens):
node run.mjs --suite clean-train --holdout clean-test --rounds 6 --replicates 4

# A real run on your own skill (spends tokens):
node run.mjs --real --skill-dir <your-skill> --suite <suite> --holdout <holdout-suite> \
  --model claude-haiku-4-5-20251001 --mutator-model claude-opus-4-8 \
  --replicates 5 --rounds 8 --data-dir ./runs/exp1
```

`--real` uses the real `claude` to build cells and `fakes/claude-mutator.mjs` to make edits. Everything
after the launcher flags passes through to the loop. Re-running **resumes** — the history persists, the
incumbent is the last kept skill, and already-evaluated genomes are skipped (content-addressed).

Launcher flags: `--real` (default off → fakes), `--data-dir <dir>` (default `./data`; use a fresh dir
to isolate an experiment), `--skill-eval <dir>` (default `../Skills/skill-eval`). Any env seam you set
yourself overrides the launcher.

## Settings — how to choose

From `config.json`, overridable per run with the matching flag.

| Setting | Flag | What it does | How to pick |
|---|---|---|---|
| build model | `--model` | the model the **skill is tested against** | optimize for the model you care about; weaker models (haiku) show bigger skill effects and cost least → best for development |
| mutator model | `--mutator-model` | the agent that **edits** the skill and reads the history | use the most capable (`claude-opus-4-8`) |
| `replicates` | `--replicates` | repeats per cell (averages model noise) | the cost↔confidence dial; more → steadier scores, fewer wrong keep/reject calls, linearly more spend. Start 3–5. |
| `rounds` | `--rounds` | how many change attempts | each round is one agent change + one evaluation; the loop just rejects non-improvements, so extra rounds explore more |
| `score.wCost` | — | weight on cost (relative to the seed's cost) | bigger = more pressure to make the skill cheaper. 0.1 ≈ "a 50% cost cut is worth +0.05 eval" |
| `score.wSteps` | — | weight on step count | keep ≪ wCost; a minor tie-breaker |
| `score.minImprovement` | — | how much the composite must rise to KEEP a change | your noise guard — raise it above run-to-run wobble so lucky noise can't get kept (or raise `replicates` to shrink the wobble) |

`--holdout` (optional) is **report only**: after the run, the champion is evaluated on the disjoint
hold-out suite and the train-vs-hold-out eval-improvement gap is printed. It never gates or steers the
search — a held-out set you optimize against just becomes a second training set. A wide gap is your
signal that the suite is too narrow / the gain didn't transfer.

**Cost.** skill-eval measures control once per suite (round 0) and reuses it; thereafter every
candidate pays **skill cells only** (`#tasks × replicates`), plus one mutator-agent call per round.
The hold-out costs a couple of extra evaluations at the end. To gauge spend, do a first real run at
`--rounds 2 --replicates 3`, read the dollar cost off skill-eval's dashboard (it prices every cell),
then scale up.

## What the agent sees each round

The mutator agent is handed a briefing (rendered from `history.json`): the objective and weights, the
incumbent's current eval/cost/steps/composite, and **every prior attempt** — what changed, the
reasoning, the per-metric deltas, and KEPT/REJECTED. So it builds on what worked and avoids what
regressed. It makes one change and returns `{summary, reasoning}`, both recorded in the history.
