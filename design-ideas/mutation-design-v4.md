# Skill Mutator — Design v4: pluggable search strategies + a UI-assembled score formula

Two orthogonal features that together break the two hardest ceilings in today's mutator:

- **A pluggable strategy registry** — the loop stops assuming *greedy hill-climb*. A common `Strategy` interface lets us drop in fanout (`branching`), merge (`crossover`), and a small population GA (`population`) side-by-side with the current search.
- **A UI-assembled score formula** — the composite stops being two hardcoded string literals and a fixed math expression. The user assembles the linear combination of `eval`, `cost`, `steps` in the launch drawer; the same tree feeds the scorer and the mutator briefing, so prose and score can no longer drift.

Both are opt-in and additive; the defaults reproduce today's behavior byte-for-byte (§7).

> Standalone over [v2](./mutation-design-v2.md) — the self-contained mutator (own stateless evaluator,
> one SQLite DB, native dashboard, swappable sandbox, multi-model gate, critic-retry loop, live-streamed
> transcripts, launcher/store dashboard). v3 (`mutation-design-v3.md`) sketched named "profiles" + a
> strategy-file *channel* but did not ship; v4 supersedes it — the profile idea becomes a *formula tree*
> (more expressive, no drift possible), and the strategy idea becomes an actual **loop topology**, not a
> prompt-only channel. Nothing in v3 is code-load-bearing so nothing has to be un-done.

## Table of contents

1. [Why v4](#1-why)
2. [What this builds on — the current mutator](#2-baseline)
3. [Feature A — pluggable mutation strategies](#3-strategies)
4. [Feature B — the custom score formula](#4-formulas)
5. [How the features interact](#5-interact)
6. [Config, CLI & launcher surface](#6-surface)
7. [Backward compatibility](#7-compat)
8. [Implementation sequencing](#8-seq)
9. [Verification plan](#9-verify)
10. [Risks & mitigations](#10-risks)
11. [Rejected alternatives & open decisions](#11-rejected)

---

## 1. Why v4 <a id="1-why"></a>

Two limits of the current mutator, each unreachable from v3's edit surface:

1. **One search topology.** `scripts/loop.js` bakes in a single **greedy hill-climb**: each round one agent mutates the incumbent, the composite decides KEEP/REJECT, and the next round mutates the last-kept genome. That is a real, working algorithm but it is the *only* one — there is no way to fan out K candidates and keep the best (`branching`), merge two prior kept genomes (`crossover`), or maintain a small pool of N in parallel (`population`). The difference is **topological**, not prompt-level, so v3's "strategy file in the briefing" cannot reach it — the loop's own control flow is the shape of the search.

2. **Hardcoded composite.** `scripts/score.js`'s `composite()` is a single linear formula (`eval − wCost·cost/seed − wSteps·steps/seed`), tunable only via `wCost` / `wSteps`. A user who wants "eval only", "eval + steps, ignore cost", or "eval − 0.05·(un-normalized cost)" has no UI path — they must edit code or zero the weight (which the agent-facing objective prose does **not** reflect, since it too is hardcoded in `loop.js`'s `renderForAgent` — the exact drift v3 §3 was written to kill). v3 answered with a *named profile registry*; v4 replaces that with a **direct block builder** in the launch drawer, so any linear combination is one row of controls away.

---

## 2. What this builds on — the current mutator <a id="2-baseline"></a>

The machinery v4 plugs into or must respect (verified against the live code):

- **[MM] Multi-model average-composite gate.** `--models a,b,c` evaluates every selected model per round; the KEEP/REJECT gate is the **average** composite (`scoreAcrossModels` + `averageScores`, `loop.js:355-364`, `:58-65`). `models[0]` is a non-weighted `headlineModel` (legacy `run.model` column + untagged artifacts dir). The strategy interface (§3) hands this concern back to the driver — strategies see the reduced composite, not the per-model breakdown, so cross-model gating is orthogonal to search topology.
- **Seed-normalized, in-memory refs.** `composite = eval − wCost·cost/seedCost − wSteps·steps/seedSteps`, per model (`score.js:47-53`). The per-model seed refs (`refByModel`) are derived at runtime from the cached seed eval on every start/resume and are **never persisted** (`loop.js:436-464`). The formula tree (§4) sits *inside* this per-model shell — the `normalize: "seed"` option maps directly to today's `cost/seedCost`.
- **The mutate step is a critic-retry loop, not a single shot.** Each round the mutator runs, `critic.js` checks its output, and a broken reference is handed back via `--feedback` — up to `criticRetries` tries (`loop.js:513-539`). v4 preserves this: a strategy's `planRound` says which mutate calls to make; each call still runs the full critic-retry loop unchanged.
- **Row-first live dashboard.** Every round (including round 0) records its attempt row **before** the eval, so the dashboard animates live cells (`loop.js:550`). Strategies must preserve this — `planRound`'s candidates each `recordAttempt` on entry, `integrateRound` calls `setAttemptOutcome` after scoring.
- **Run identity + fresh-run nonce.** `deriveRunId` hashes `{suite, holdout, models, replicates, weights, seedHash, nonce}` (`loop.js:94-98`); nonce is folded **only when present** so legacy ids are stable. v4 extends this pattern for `strategy` and `formula` (§3.5, §4.5).
- **The no-skill floor** (v3 Feature C, the only v3 feature that shipped, `loop.js:235-236`, `:395-404`) is *report-only* — it never touches the score. v4's formula operates on skill cells only, matching the existing `rawScores` filter (`score.js:23-31`).
- **The launcher's placeholder mode picker.** `launcher.js:168` already ships a "mutation mode" dropdown with **one** option (`"Hill-climb (greedy · composite)"`) and a hint slot. v4 fills it with the strategy registry; the picker → conditional-form scaffold is already in place.

Every feature below is opt-in and additive over this; with both off, the briefing, the score, the run id, and the dashboard are byte-identical to today (§7).

---

## 3. Feature A — pluggable mutation strategies <a id="3-strategies"></a>

### 3.1 The `Strategy` interface

A strategy is a module under `scripts/strategies/`, exporting one object:

```js
// scripts/strategies/greedy.js
export default {
  id: "greedy",
  label: "Hill-climb (greedy)",
  description: "Single-agent greedy search: one change per round, keep only if composite improves.",
  needsParent2: false,                                 // does mutate.js get a --parent2?

  // Called once per round, BEFORE any mutate calls. Returns the candidates to build+score this round.
  // ctx carries: { db, runId, round, incumbent, incumbentByModel, refByModel, formula, models,
  //               minImprovement, attempts (immutable), state (mutable, per-strategy scratch) }.
  planRound(ctx) {
    return {
      candidates: [
        { parentHash: ctx.incumbent.candidateHash,   // ONE parent for greedy
          parent2Hash: null,                          // (crossover/population override)
          briefingHint: null,                         // extra prose the loop appends to the briefing
          role: null,                                 // dashboard tag ("candidate", "elite", ...)
          siblingGroup: null,                         // group id for branching's K children
        },
      ],
    };
  },

  // Called AFTER all candidates in the round have been mutated + evaluated. Returns the incumbent
  // for the NEXT round + a note the driver stamps on the round's kept row.
  //   results: [{ candidate, cand.hash, scored.avg, scored.byModel, deltas, refs, m }]
  integrateRound(ctx, results) {
    const r = results[0];
    const kept = r.deltas.composite > ctx.minImprovement;
    return {
      keeps: [{ index: 0, kept }],                   // which candidate rows to mark KEPT (0..N-1)
      incumbentHash: kept ? r.cand.hash : ctx.incumbent.candidateHash,
      note: null,
      poolSnapshot: null,                            // (population only)
    };
  },
};
```

`ctx.state` is a strategy-owned scratchpad the driver carries across rounds — `population` uses it for the pool, `branching` for sibling ids, others leave it `{}`. On resume the driver rebuilds it from the DB (§3.4).

### 3.2 Built-in strategies

**`greedy`** — extracted from today's `loop.js:501-571` body verbatim, wrapped in the interface. One candidate per round off `ctx.incumbent.candidateHash`; keep iff the composite delta clears `minImprovement`. This is the byte-parity target for §7.

**`branching`** — K-fanout keep-best. `planRound` returns K candidates all rooted at `ctx.incumbent.candidateHash`; each candidate's `briefingHint` names the *sibling summaries produced so far this round* so the mutator can deliberately diversify (this is the v3 "diversity without temperature" trick — a same-round sibling list, not just a history-wide diff). All K share a `siblingGroup` id (a UUID minted in `planRound`). `integrateRound` picks the candidate with the highest composite, marks it KEPT iff it beats `ctx.incumbent`, and marks the rest REJECTED but records their attempts (visible in the dashboard as siblings under one round). Options: `width` (int, default 3).

**`crossover`** — merge two prior kept genomes. `planRound` returns one candidate with `parentHash = incumbent.candidateHash` and `parent2Hash = <second-highest kept genome from attempts, by composite>`. The mutator receives both parents' skill trees (parent1 as the working directory, parent2 diffed against parent1 in the briefing) and is asked to combine strengths. `mutate.js` and `agents/claude-mutator.mjs` gain a `--parent2 <dir>` seam under the strategy's `needsParent2: true` flag — no other strategy uses it (population may, per §3.2 population). Options: `parent2` selector — `top-2` (default), `random-kept`, `last-rejected` (a diagnostic mode: "salvage a rejected idea"). `integrateRound` keeps iff the delta clears `minImprovement`, same rule as greedy.

**`population`** — a lightweight generational GA. Maintains a pool of `N` genomes with per-genome composite scores in `ctx.state.pool`. Each **generation** (= one `--rounds` tick):

1. `planRound` selects `M` parent slots (rank-weighted from the current pool). For each slot, with probability `crossoverRate` pick a **second** parent (also rank-weighted, distinct) and emit a `parent2Hash` alongside `parentHash`; otherwise emit a mutate-only child. All M share a `siblingGroup` id.
2. All M children run through the standard critic-retry + evaluate.
3. `integrateRound` inserts each new child into the pool (with its composite), then **evicts the worst** until the pool is back at N. The "incumbent" reported by the driver is `max(pool, key=composite)`, so the dashboard's "current best" always tracks the pool leader. The end-of-generation pool is snapshotted onto the round-latest attempt row as `pool_snapshot` (JSON: `[{hash, composite}, ...]`) so a crashed run resumes with the correct pool state.

Options: `pool` (int N, default 4), `children` (int M, default 2), `crossoverRate` (0–1, default 0.5). Cost: **M mutate + M evaluate per generation**, so `--rounds 8` at defaults = 16 evaluations (twice a greedy run). Reuses the `crossover` `--parent2` seam; requires `needsParent2: true`.

At the seed / round-0 the pool starts as `[{hash: seedHash, composite: seedComposite}]` — the pool grows into N over the first few generations rather than needing an explicit "initial diverse population" step (which would require its own eval budget, and which the greedy branching search's first few rounds already provide implicitly).

### 3.3 Where it plugs into `scripts/loop.js`

Two extract-and-delegate refactors, kept small:

1. **Resolve the strategy once,** alongside the other knobs (~`loop.js:196`):
   ```js
   const strategy = STRATEGIES[arg("--strategy", cfg.strategy ?? "greedy")];
   if (!strategy) { console.error(`unknown --strategy`); process.exit(1); }
   const strategyOpts = { ...(cfg.strategyOpts ?? {}), ...(arg("--strategy-opts") ? JSON.parse(arg("--strategy-opts")) : {}) };
   ```

2. **Delegate the per-round body** (today `loop.js:501-571`). Roughly:
   ```js
   for (let r = startRound; r <= (db.roundsTarget(runId) ?? rounds); r++) {
     const plan = strategy.planRound({ ...ctx, round: r });
     const results = [];
     for (const cand of plan.candidates) {
       const outDir = path.join(WORK_DIR, `round-${r}${plan.candidates.length > 1 ? `.c${results.length}` : ""}`);
       // ⇩ existing critic-retry loop, unchanged, per candidate
       const built = await buildOne(cand, outDir);
       if (!built.ok) { results.push(built); continue; }
       // ⇩ record attempt row eagerly (row-first liveness), then score
       db.recordAttempt({ runId, round: r, candidateHash: built.cand.hash, parentHash: cand.parentHash,
                          parent2Hash: cand.parent2Hash, siblingGroup: cand.siblingGroup,
                          strategyRole: cand.role, summary: built.m.summary, reasoning: built.m.reasoning });
       const scored = await scoreAcrossModels(built.cand.hash, suite, refByModel, ["skill"], formula);
       results.push({ cand: built.cand, scored, m: built.m, deltas: computeDeltas(scored.avg, incumbent.scores) });
     }
     const step = strategy.integrateRound(ctx, results);
     // driver stamps KEEP/REJECT + pool_snapshot on the recorded rows
     for (const { index, kept } of step.keeps) {
       db.setAttemptOutcome(runId, r, { scores: results[index].scored.avg, deltas: results[index].deltas, accepted: kept,
                                        poolSnapshot: index === 0 ? step.poolSnapshot : null });
     }
     if (step.incumbentHash !== incumbent.candidateHash) incumbent = incumbentFromHash(step.incumbentHash);
   }
   ```

The critic-retry inner loop moves into a small `buildOne(cand, outDir)` helper that the driver calls per candidate, so its shape is unchanged (per-candidate feedback file, `criticRetries` cap, unfixable → error attempt).

### 3.4 Cost & attempts schema

| Strategy | Mutate calls / round | Evaluate calls / round | New DB fields written |
|---|---|---|---|
| `greedy` | 1 | 1 | *(none — parity)* |
| `branching` | K (default 3) | K | `attempts.sibling_group`, `attempts.strategy_role = "candidate"` |
| `crossover` | 1 | 1 | `attempts.parent2_hash` |
| `population` | M (default 2) | M | `attempts.sibling_group` (per generation), `attempts.parent2_hash` (crossover children), `attempts.pool_snapshot` on the last row of each generation (JSON: `[{hash, composite}, ...]`, top-N by composite) |

DDL additions to `attempts` (nullable, via the `try { ALTER TABLE … ADD COLUMN … } catch {}` pattern the rest of the schema uses — the same idempotent migration pattern as `runs.models`/`launch_json`/`rounds_target`):

```
sibling_group   TEXT    NULL
strategy_role   TEXT    NULL
parent2_hash    TEXT    NULL
pool_snapshot   TEXT    NULL     -- JSON string
```

`greedy` runs write nothing new, so existing rows and existing greedy-flow runs are unchanged. Nothing about the primary key `(run_id, round)` moves — `branching`/`population` sibling rows share a round but the driver assigns them distinct sub-round ids (e.g. `round = r*1000 + i` on the row, with the reporting round still `r`), *or* — cleaner — the primary key drops the `round`-uniqueness assumption and gains a `sequence` column. Design choice deferred to §11 open decisions; the minimally-disruptive default is a `sequence INTEGER NOT NULL DEFAULT 0` column so the PK becomes `(run_id, round, sequence)` (greedy rows keep `sequence=0`, so their PK matches today).

**Resume from DB.** On startup with `population`, the driver rebuilds `ctx.state.pool` by reading the most recent non-null `pool_snapshot` for the run's max round; on `branching` it just re-reads `attempts` for the last round to know which siblings ran. Neither strategy needs a per-run scratch file — the DB is the source of truth.

### 3.5 Run identity

Extending `deriveRunId` (`loop.js:94-98`) with the same folded-only-when-non-default pattern as `nonce`, so every existing greedy run keeps its exact id:

```js
const identity = { suite, holdout, models: [...models].sort(), replicates, weights, seedHash };
if (nonce) identity.nonce = nonce;
if (strategy?.id && strategy.id !== "greedy") identity.strategy = strategy.id;
if (strategyOpts && Object.keys(strategyOpts).length) identity.strategyOpts = strategyOpts;
```

`strategy` + `strategyOpts` also ride `launchJson` so "Add rounds" replays them onto the same id.

---

## 4. Feature B — the custom score formula <a id="4-formulas"></a>

**Linear-only for v4.** The formula is a sum of `coefficient · (metric / normalizer)` terms — no gates, thresholds, or lexicographic tiebreakers. Non-linear shapes ("count steps only once eval > 0.9", strict priority order) are deferred to §11; the four v3 profiles all reduce to this linear form so nothing in v3's design intent is lost.

### 4.1 The formula tree

```json
{
  "terms": [
    { "metric": "eval",  "coefficient":  1.0, "normalize": "none" },
    { "metric": "cost",  "coefficient": -0.1, "normalize": "seed" },
    { "metric": "steps", "coefficient": -0.01, "normalize": "seed" }
  ]
}
```

- **`metric`** — one of `eval`, `cost`, `steps` (the three raw means today's `rawScores` returns).
- **`coefficient`** — any real number; the UI defaults to `+1` for `eval`, `-0.1` for `cost`, `-0.02` for `steps`.
- **`normalize`** — `"seed"` (divide by the per-model seed's value, today's `cost/seedCost` behavior) or `"none"` (raw).

The above example is byte-equivalent to today's `composite` — the default formula reproduces the current score exactly, so §7's parity check is a pure math identity.

### 4.2 Evaluator — `scripts/formulas.js` (new)

```js
export const METRICS = ["eval", "cost", "steps"];

// The linear reducer. Missing metrics drop out (a term whose metric never landed adds 0).
export function evalFormula(formula, raw, ref) {
  let s = 0;
  for (const t of formula.terms) {
    const v = raw[t.metric];
    if (v == null || !Number.isFinite(v)) continue;
    const denom = t.normalize === "seed" ? (ref?.[t.metric] || 1) : 1;
    s += t.coefficient * (v / denom);
  }
  return s;
}

// Stable string form for run identity + display. Terms sorted by (metric, normalize) so
// permutation and identical-shape re-entries hash to the same run id.
export function canonicalize(formula) {
  const sorted = [...formula.terms]
    .filter((t) => METRICS.includes(t.metric) && (t.normalize === "seed" || t.normalize === "none"))
    .sort((a, b) => a.metric.localeCompare(b.metric) || a.normalize.localeCompare(b.normalize));
  return JSON.stringify({ terms: sorted.map((t) => ({ metric: t.metric, coefficient: +t.coefficient, normalize: t.normalize })) });
}

// Human-readable form for the mutator briefing + the dashboard preview.
//   proseFor(defaultFormula) === "eval − 0.10·(cost / seed cost) − 0.02·(steps / seed steps)"
export function proseFor(formula) { … }

// Derive the default formula from a legacy cfg.score block, so an untouched config.json produces
// the exact composite the loop uses today.
export function defaultCompositeFrom(scoreCfg) {
  return { terms: [
    { metric: "eval",  coefficient:  1.0,                                normalize: "none" },
    { metric: "cost",  coefficient: -(scoreCfg?.wCost ?? 0.1),           normalize: "seed" },
    { metric: "steps", coefficient: -(scoreCfg?.wSteps ?? 0.02),         normalize: "seed" },
  ]};
}

// Which metrics appear in this formula (for briefing / delta filtering).
export function activeMetrics(formula) { return new Set(formula.terms.map((t) => t.metric)); }
```

`scripts/score.js`'s `composite()` becomes a thin wrapper:

```js
export function composite(raw, ref, formula) { return evalFormula(formula, raw, ref); }
```

`scoreEvaluation`'s 5th arg (today `weights`) becomes `formula`. The DB `attempts` schema is unchanged — `composite` is still one number per row, now "the active formula's scalar" instead of "the hardcoded formula's scalar".

### 4.3 Where it plugs into `scripts/loop.js`

- **Resolve** the formula near the other knobs (~`loop.js:196`), in this precedence:
  1. Launcher: `--formula-json '<inline JSON>'` (the drawer passes structured JSON; parsed to an object).
  2. CLI: `--formula <file>` (a JSON file).
  3. Fallback: `defaultCompositeFrom(cfg.score)` (full back-compat for existing `config.json` files).

- **Thread** the formula into `scoreAcrossModels(hash, s, refByModel, conditions, formula)` — replacing the fixed `weights` positional — and into `renderForAgent(..., { formula })`.

- **`renderForAgent`:**
  - **Objective** — the multi/single-model averaging wrapper stays (`loop.js:117-132`), but the priority clause is derived from `proseFor(formula)` instead of the two hardcoded literals. Under `pure-eval` (`{eval:+1}`) the agent reads "maximize `eval`; cost and steps do not count".
  - **Score lines** (`loop.js:134-149`) — filter to `activeMetrics(formula)`. Under `pure-eval` the incumbent block shows only the `eval` line, avg and per-model. This is the single source of truth for "what does the score value" — no independently-hardcoded prose to drift.
  - **Delta lines** (`loop.js:181-183`) — same filter.
  - **Only the prose is shown, not the raw JSON tree.** The agent reads natural language, matching the rest of the briefing; the JSON adds tokens without adding clarity for a Sonnet/Opus-class reader.

### 4.4 The UI block builder

Lives in `scripts/webpages/lib/launcher.js`, in the *Advanced* `<details>` section, replacing the "cost weight / step weight" number inputs with a term list:

```
Score formula                                              (v4)
  ┌──────────────────────────────────────────────────────────┐
  │ + eval    × [ 1.00 ]   normalize: [ none ▾ ]     [−]     │
  │ + cost    × [−0.10 ]   normalize: [ seed ▾ ]     [−]     │
  │ + steps   × [−0.02 ]   normalize: [ seed ▾ ]     [−]     │
  │ [ + add term ▾ ]  eval | cost | steps                     │
  │                                                          │
  │ preview:  eval − 0.10·(cost / seed cost) − 0.02·(steps / seed steps)
  └──────────────────────────────────────────────────────────┘
```

- Each row is a `{metric, coefficient, normalize}` triple: metric dropdown, coefficient number input (signed), normalize dropdown (`none` / `seed`), remove button.
- The "add term" button opens a metric dropdown (only offering metrics not already added — the linear formula has no reason to include the same metric twice; if a future extension wants weighted-sum-of-same-metric it can lift that constraint).
- The bottom preview line runs `proseFor(formula)` live — the user sees exactly the string the mutator agent will read.
- The default state is `defaultCompositeFrom(cfg.score)` — an untouched drawer produces byte-identical run identity + prose to today (§7).

A new `formulaBuilder({ initial, onChange })` widget lives in `scripts/webpages/lib/components.js`; the launcher instantiates it and reads its state on submit.

**Strategy picker.** The existing `MODES` placeholder in `launcher.js:168` is replaced with the strategy registry (four options: greedy, branching, crossover, population). A conditional sub-form appears below the picker with the per-strategy options (§3.2):

```
Strategy: [ greedy ▾ ]     ← Hill-climb (greedy)

    (greedy: no options)

    (branching: width [ 3 ])

    (crossover: parent2 [ top-2 ▾ ])

    (population: pool [ 4 ]  children [ 2 ]  crossoverRate [ 0.50 ])
```

`server.js`'s `startLaunch` translates the new fields into `run.mjs` argv: `--strategy <id>`, `--strategy-opts '<json>'`, `--formula-json '<json>'`.

### 4.5 Run identity

Same pattern as strategies — folded in only when the canonical form differs from the default composite, so existing runs' ids are byte-stable:

```js
const canonical = canonicalize(formula);
const isDefault = canonical === canonicalize(defaultCompositeFrom(cfg.score));
if (!isDefault) identity.formula = canonical;
```

Because `canonicalize` sorts terms and normalizes coefficients, a user who rebuilds the same shape in the UI (same terms, same coefficients, same normalize) reproduces the exact same run id — so "Add rounds" from the UI reliably lands on the running row.

---

## 5. How the features interact <a id="5-interact"></a>

The two features are orthogonal — strategies own the *search topology*, formulas own the *value function* — but they compose in a few concrete places:

- **Every strategy scores via the same formula.** `scoreAcrossModels(hash, s, refByModel, conditions, formula)` is the single scorer; `population`'s pool ranking, `branching`'s "pick the best sibling", `crossover`'s KEEP/REJECT, and `greedy`'s KEEP/REJECT all read the same scalar. Change the formula, every strategy re-ranks accordingly.
- **Briefing filtering applies once.** `renderForAgent` filters score + delta lines to `activeMetrics(formula)` regardless of strategy — under `pure-eval × branching`, the K sibling summaries show only their eval delta.
- **Run identity composes.** A `population` + custom-formula run folds both `strategy` and `formula` into `deriveRunId`; a plain `greedy` + default formula folds neither, matching today's ids exactly.
- **`minImprovement` stays a global knob.** It applies to every strategy's KEEP/REJECT step, and it is in the *formula's scalar units* (§10). Under a `pure-eval` formula, `minImprovement = 0.01` means "raise raw eval by 0.01"; under the default composite it means the same as it does today. Documented, not per-profile.
- **The strategy briefing hint rides the same briefing file.** A strategy's per-candidate `briefingHint` (e.g. `branching`'s sibling summaries) is appended to `BRIEFING_FILE` after `renderForAgent` writes it, so the mutator sees objective → strategy hint → history in a single briefing. This preserves the critic-retry loop's "re-render briefing every retry" behavior (`loop.js:502-505`).

Neither feature interacts with the **no-skill floor** (v3 §C, `--floor`) — the floor is report-only, evaluated once at round 0 per model, and never enters the scorer or the KEEP/REJECT gate. It stays a report-only reference line under any strategy + formula combination.

---

## 6. Config, CLI & launcher surface <a id="6-surface"></a>

`config.json` gains three new top-level defaults; `score.wCost` / `score.wSteps` stay, now consumed only by `defaultCompositeFrom`:

```jsonc
{
  "strategy":    "greedy",              // registry id
  "strategyOpts": {},                   // e.g. { "width": 3 } for branching
  "formula":     null,                  // null → defaultCompositeFrom(cfg.score)
  "score": {
    "wCost": 0.1,                       // legacy hint; feeds defaultCompositeFrom when formula is null
    "wSteps": 0.02,
    "minImprovement": 0.0
  }
}
```

**CLI (`scripts/loop.js`)** — parallel to the existing `--w-cost` / `--replicates` overrides:

- `--strategy <id>` → `cfg.strategy` (default `"greedy"`).
- `--strategy-opts '<json>'` → merged over `cfg.strategyOpts`.
- `--formula-json '<inline-json>'` → parses inline (launcher uses this).
- `--formula <file>` → reads a JSON file (CLI convenience).

`run.mjs` already passes loop flags straight through; adding these needs only a synopsis update in its `--real`/`--serve` help.

**Launcher / dashboard.** The home-page "New run" drawer already exposes the strategy dropdown scaffold (`launcher.js:168`) and the composite-gate advanced section (`launcher.js:171-181`). v4 fills both:

- Strategy dropdown becomes the 4-entry registry, with a conditional per-strategy sub-form (§4.4).
- The `wCost` / `wSteps` inputs are replaced by the block builder widget (§4.4), backed by a `formulaBuilder` component.
- On submit the drawer POSTs `{ strategy, strategyOpts, formula }` to `/api/launch`; `startLaunch` translates them into the CLI flags above.

**Replay (`launchJson`).** "Add rounds" / additive resume replays the run's exact spec. `strategy`, `strategyOpts`, and `formula` all ride `launchJson`. Because `deriveRunId` folds them only when non-default, an "Add rounds" on a greedy-default-formula run keeps the same id as it does today; on a custom-strategy/custom-formula run it lands on the *matching* custom id.

---

## 7. Backward compatibility <a id="7-compat"></a>

- **Defaults reproduce today's behavior exactly.** `strategy=greedy` + `formula=null` (→ `defaultCompositeFrom(cfg.score)`) → identical objective prose, identical KEEP/REJECT, identical numbers, identical run id, identical champion hash. This is the load-bearing parity check driving §9's default-parity test.
- **`deriveRunId` is byte-stable for existing runs.** `strategy` folded only when ≠ `greedy`; `formula.canonical` folded only when ≠ `defaultCompositeFrom(cfg.score).canonical`. Both mirror v3's `nonce` pattern.
- **DB schema is additive.** All new `attempts` columns are nullable; old rows and greedy-default-formula rows write nothing new. The `(run_id, round, sequence)` PK extension is backward-compatible via `sequence DEFAULT 0` (§3.4).
- **Legacy `score.wCost` / `score.wSteps` still work.** They feed `defaultCompositeFrom` when no formula is set, so an untouched `config.json` produces the same numbers as before. Zero migration required.
- **`renderForAgent` signature** — internal to `loop.js`, no external caller.
- **Agent-bin contract** — `--parent2` is optional; the fake mutator and `claude-mutator.mjs` ignore it unless the strategy sets it. Existing mutator bins keep working.
- **Live dashboard** — greedy runs render exactly as today. The new attempt columns just carry `NULL` for greedy rows; the dashboard's existing renderers gate on non-null.

---

## 8. Implementation sequencing <a id="8-seq"></a>

Each step lands independently on the fakes (`run.mjs` default — deterministic, zero spend):

```
1  formulas.js         evalFormula + canonicalize + proseFor + defaultCompositeFrom + activeMetrics.
                        Pure module; unit-tested for parity with today's composite() math.
2  score.js            composite() → thin wrapper on evalFormula; scoreEvaluation's 5th arg is formula.
                        Loop still passes a weights-derived formula; all numbers byte-identical.
3  loop.js resolve      --formula-json / --formula / cfg.formula → formula object; deriveRunId folds
                        canonical form only when non-default; launchJson carries the formula.
4  renderForAgent       objective prose from proseFor(formula); score + delta lines filtered to
                        activeMetrics(formula); briefing byte-identical when formula is the default.
5  db.js schema         ALTER TABLE attempts ADD COLUMN sibling_group / strategy_role / parent2_hash /
                        pool_snapshot, all NULL; add sequence INTEGER DEFAULT 0 for sub-round rows.
                        (Try-catch idempotent migration, same pattern as models/launch_json.)
6  strategy registry    scripts/strategies/{index,greedy,branching,crossover,population}.js.
                        greedy is today's loop body extracted and wrapped; branching/crossover/
                        population implement planRound/integrateRound per §3.2.
7  loop.js delegate     Per-round body refactored behind strategy.planRound → per-candidate critic-
                        retry+evaluate → strategy.integrateRound. deriveRunId folds strategy only
                        when ≠ greedy. Per-strategy ctx.state carried across rounds; rebuilt from DB
                        on resume.
8  crossover seam       mutate.js + agents/claude-mutator.mjs gain --parent2 <dir>; the loop passes
                        it when the active strategy sets needsParent2. Briefing shows both parents'
                        skill diffs; unused by greedy/branching.
8b population glue      pool state = ctx.state.pool. Snapshot onto pool_snapshot at the end of each
                        generation's last attempt row. On resume, read the max-round non-null
                        pool_snapshot and rehydrate. Rank/tournament helpers stay inside population.js.
9  UI formula builder    formulaBuilder({initial,onChange}) widget in webpages/lib/components.js;
                        launcher.js replaces wCost/wSteps inputs with it; live proseFor preview.
10 UI strategy picker    launcher.js MODES → strategy registry; per-strategy sub-form (width /
                        parent2 / pool·children·crossoverRate) revealed conditionally.
11 server.js argv        startLaunch translates {strategy, strategyOpts, formula} into --strategy
                        / --strategy-opts / --formula-json for the run.mjs child.
12 dashboard surfaces    Run page shows the active formula (prose) beside the composite curve;
                        cluster branching/population siblings by sibling_group under a single round
                        card; expose pool_snapshot as a small "current pool" panel for population runs.
```

Spine 1 → 2 → 3 → 4 is Feature B backend (zero-behavior at defaults). 5 → 6 → 7 is Feature A backend. 8 unlocks `crossover`. 8b unlocks `population`. 9–12 are the UI surfaces, safe to land in any order once 4 + 7 are in.

---

## 9. Verification plan <a id="9-verify"></a>

On the fakes (`run.mjs` default — deterministic, zero spend):

- **Default parity.** No `--strategy`, no `--formula`, no `--formula-json` → identical objective prose, run id, champion hash, KEEP/REJECT sequence, displayed scores as the same run pre-v4. This is the load-bearing back-compat check.
- **Formula canonicalization.** Two formulas with permuted term order + numerically-identical coefficients round-trip through `canonicalize` to the same string → the same run id. Numerically-different coefficients produce a different id.
- **Custom formula — `pure-eval`.** `--formula-json '{"terms":[{"metric":"eval","coefficient":1,"normalize":"none"}]}'` → the briefing objective clause says "maximize `eval`; cost and steps do not count"; the incumbent block shows only the eval line; each attempt's delta line shows only `d_eval`; a scripted candidate that raises cost / steps but leaves eval flat is **KEPT**; the run id differs from the same run without `--formula-json`.
- **Custom formula — `eval − 0.05·cost` (un-normalized).** `--formula-json '{"terms":[{"metric":"eval","coefficient":1,"normalize":"none"},{"metric":"cost","coefficient":-0.05,"normalize":"none"}]}'` → prose reads `eval − 0.05·cost` (no `/ seed` clause); the scorer numerically matches a direct `eval - 0.05*cost` reference calculation on the same DB rows.
- **Branching.** `--strategy branching --strategy-opts '{"width":3}'` → each round produces 3 attempt rows with the same `sibling_group` and `strategy_role="candidate"`, one marked `accepted=true` (the highest composite); the incumbent for round r+1 is that one. Run id differs from `greedy`.
- **Crossover.** `--strategy crossover` on a run with ≥2 prior kept genomes → mutate.js is invoked with `--parent2 <second-best-genome-dir>`; the fake mutator's crossover branch (scripted: adopt parent1's rules + parent2's SKILL.md body) produces a deterministic hash; the attempt row carries the expected `parent2_hash`.
- **Population.** `--strategy population --strategy-opts '{"pool":3,"children":2,"crossoverRate":0.5}'` → each generation produces 2 sibling rows; the pool never exceeds 3; the round-latest row's `pool_snapshot` is a JSON array of 3 `{hash, composite}` objects sorted by composite desc; the reported champion at run end is the pool's max. A killed and resumed run rehydrates the pool from `pool_snapshot` and produces the same next generation.
- **Resume with switched strategy.** Switching `--strategy` produces a new run id (not a resume); switching only `--strategy-opts` from an empty object to a non-empty one likewise. This is the "identity-hash" guard.
- **UI round-trip.** Assembling the current default in the block builder (same terms, same coefficients) and launching → the same run id as launching from CLI with no `--formula-json`. Adding or changing a term → different run id.
- **Empty-formula guard.** A formula with zero terms (or all-zero coefficients) is rejected at launch (`formulas.validate(formula)`), not silently scored as `0`. Same for an unknown metric or invalid normalize value. Fail loud, not silent.
- **Briefing filter under all strategies.** `pure-eval × branching` × `pure-eval × population` — the score + delta filtering applies uniformly regardless of strategy; no strategy's briefing hint leaks a cost/steps mention.

---

## 10. Risks & mitigations <a id="10-risks"></a>

- **Prose/score drift re-emerging.** The whole point of B is one source of truth — if anyone later hardcodes the objective priority again, drift returns. → assemble the priority clause from `proseFor(formula)` in *one* place both model-count branches call; assert in a test that the rendered prose equals `proseFor` for the default formula (both branches).
- **`minImprovement` means different strictness per formula.** Under `pure-eval` it gates raw eval deltas; under the default composite it gates a weighted quantity. → document it as "in the active formula's scalar units"; consider a "min improvement as a fraction of |formula|" mode as an open decision (§11).
- **`sequence` PK extension is subtle.** Existing (`run_id`, `round`) → (`run_id`, `round`, `sequence DEFAULT 0`) keeps greedy rows byte-identical, but code that keys on the old PK must be audited. → grep for `(run_id, round)` PK usage; the `db.setAttemptOutcome(runId, r, …)` call sites will need a `sequence` arg (default 0 to keep greedy quiet).
- **`branching` and `population` cost.** K× or M× the mutate + evaluate calls per round — a real-token run at defaults doubles or triples spend. → surfaced in the launch drawer as a live "estimated cost multiplier" beside the strategy picker, so the choice is informed. Document in the README's "Cost" section.
- **`crossover` briefing is longer.** Two skill diffs, not one — the mutator briefing grows. → cap `parent2` diff at the same `DIFF_MAX_LINES` (80) as the other attempt diffs; make it opt-in per strategy.
- **`population` on resume needs consistent pool state.** A crashed generation half-finished means the last attempt row has no `pool_snapshot` yet. → on resume, if the last generation has any row with `pool_snapshot=NULL`, the driver re-runs *only the unfinished children* of that generation (their PKs are known, their evals resume like today's evaluations) and completes the snapshot then. No re-mutation of already-built children.
- **UI complexity in the builder.** Users can assemble nonsense formulas (all-zero coefficients, no `eval` term). → light validation at submit + a preview showing the prose; malformed submits show a red inline error rather than starting a doomed run. The submit button disables until the preview parses.
- **Missing metric fallback.** A formula referencing `steps` on an evaluation where step counts didn't land → `evalFormula` drops that term (returns 0 for the contribution). → intentional and documented — matches today's `composite()` behavior of falling back to `?? 0`. Alternative "hard-fail on missing" is rejected: transient missing data (e.g. a partially-run cell) should not kill an entire round.

---

## 11. Rejected alternatives & open decisions <a id="11-rejected"></a>

**Rejected**

- **Named profile registry (v3 §3).** Nailed the "one source of truth" idea but added a dictionary layer between the user and the formula. The block builder is strictly more expressive (any linear combination, not just four presets) and removes the mapping step.
- **A `weights` vector in config, no builder.** Works for the four v3 profiles but leaves the term-priority prose, displayed-terms list, and un-normalized mode with no coherent home. The formula tree is that home.
- **Strategy as a briefing file only (v3 §2).** A prose "how to mutate" file cannot change the loop's topology — greedy stays greedy. v3's strategy channel is unreachable from a search-shape ask.
- **Show the raw JSON formula tree to the agent alongside the prose.** Adds ~50–200 tokens per briefing for zero decision-quality gain; the prose is the natural-language representation that every other briefing block uses. → prose only.
- **Enforce the wall in storage (a per-strategy scratch table).** Would isolate strategy state from `attempts`. → rejected: `attempts` is already the reconstruction source of truth on resume; a parallel table adds a sync burden. `pool_snapshot` as a JSON column on the round's last row is the cheapest path.
- **Non-linear formulas in v4.** Gates and lex-order would fold cleanly into `evalFormula` as an alternative reducer, but the UI complication (nested blocks, gate primitive, priority-order controls) is substantial. → deferred to §11 open.
- **Population strategy without crossover.** A mutate-only GA (no `parent2`) would be simpler but loses the topology's main advantage over parallel branching. → keep crossover; `crossoverRate=0` reduces the strategy to a mutate-only GA if a user wants that shape.

**Open decisions**

1. **PK extension for siblings.** `(run_id, round, sequence DEFAULT 0)` vs sub-round encoded into `round` (`round = r*1000 + i`). Lean: `sequence` — cleaner semantically, one migration.
2. **`minImprovement` per formula.** A `wCost=0` formula wants a different min-improvement bar than the default composite. Options: (a) keep global (today's shape, documented as "in the active formula's units"); (b) allow the block builder to specify a per-run `minImprovement`. Lean: (a), revisit if users complain.
3. **Cost estimate in the drawer.** Should the strategy picker show a "K×" / "M×" cost multiplier live? Straightforward but requires knowing the run's `--rounds` up front. Lean: yes, once the UI has the strategy sub-form fields.
4. **Beam search on `branching`.** Keep top-B siblings (not just top-1) into the next round. Natural extension; `sibling_group` schema already supports it. Deferred to a future variant, not a v4 built-in.
5. **Per-model formula terms.** A term qualified by `{metric, model}` — e.g. weight haiku's eval higher than sonnet's. Would let the user optimize for a specific model in a multi-model run. Deferred; the current `averageScores` reduction happens before `evalFormula`, so per-model terms need an earlier hook and a matching UI row.
6. **Non-linear reducers.** `min`/`max`, gates, lex order. The `formula` object can grow a `type: "linear" | "gated" | ...` discriminator; the linear reducer stays the default. Ship linear first; add on real demand.
