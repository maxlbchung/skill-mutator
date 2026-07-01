# Skill Mutator — Design v3: a mutation-strategy channel, selectable scoring profiles, a no-skill floor

Three small, independent additions to what the mutator agent is **told**, to what "better" **means**, and to
what the run is **measured against** — built on the mutator **as it stands today**, not the v2 snapshot. The
first two reduce to inputs of `renderForAgent()` and the score function; the third finally uses the `control`
condition the evaluator already supports and draws it as a reference line. Nothing in the evaluator core, the
genome store, the sandbox, the critic-retry loop, or the launcher/dashboard moves — they are the substrate
these features ride.

> Additive over [v2](./mutation-design-v2.md). v2 made the mutator self-contained (its own stateless
> evaluator, one SQLite DB, a native dashboard, a swappable sandbox). The code has since grown a multi-model
> gate, a critic-feedback retry loop, live-streamed transcripts, and a launcher/store/round-control
> dashboard (summarized below). v3 leaves all of that intact and changes only the **mutate step's prompt
> inputs**, the **score → objective coupling**, and the **dashboard's frame of reference**. Feature C also
> resolves v2 open-decision §14.2 (control as a dashboard feature).

> **Three reconciliations with the current code are tagged inline:** **[MM]** = the multi-model
> average-composite gate; **[AXIS]** = the optimization curve plots *composite*, not *eval*; **[NAME]** = the
> dashboard already uses "baseline" to mean the seed (round 0). Each is called out where it bites.

## What this builds on — the current mutator <a id="0-baseline"></a>

The relevant machinery v3 plugs into or must respect (verified against the live code):

- **[MM] Multi-model average-composite gate.** `--models a,b,c` evaluates every selected model each round;
  the KEEP/REJECT gate is the **average** composite across them (`scoreAcrossModels` + `averageScores`,
  `loop.js:285-292`, `:57-64`). All models are weighted **equally** — `models[0]` is a non-weighted
  `headlineModel` (legacy `run.model` column + untagged artifacts dir only, `loop.js:176-185`). The agent is
  handed the average **and** a per-model breakdown (`renderForAgent`, `loop.js:124-140`).
- **Seed-normalized, in-memory refs.** `composite = eval − wCost·cost/seedCost − wSteps·steps/seedSteps`,
  per model (`score.js:34-38`). The per-model seed refs (`refByModel`) are derived at runtime from the cached
  seed eval on every start/resume and are **never persisted** — `runs.ref_cost`/`ref_steps` and
  `db.updateRunRef` were removed (`loop.js:309-312`, `:334-337`). This matters to **C** (§4.4): there is no
  longer a post-seed run-row write to piggyback on.
- **The mutate step is a critic-retry loop, not a single shot.** Each round the mutator runs, a cheap
  reference critic checks its output, and a broken reference is handed **back** to the agent via a
  `--feedback` file so it fixes its own output in place — up to `criticRetries` tries (`loop.js:382-395`;
  `mutate.js` `--feedback`; `claude-mutator.mjs`). So the agent already has **two** input channels: the
  briefing (`--history`) and the in-round complaint (`--feedback`). This matters to **A** (§2).
- **Live-streamed transcripts + attributed failures.** The mutator streams its transcript to
  `SKILL_EVAL_MUTATE_LOG` live, so a timeout (launcher force-kill) still leaves a record; failures are
  attributed (timeout vs non-zero exit vs exit-0-no-skill) (`mutate.js`, `claude-mutator.mjs`).
- **Row-first live dashboard + launcher/ops.** Every round (including round 0) records its attempt **before**
  the eval, so the dashboard animates a live card whose build/grade bars fill as cells complete
  (`loop.js:320`). The dashboard now owns a launch drawer (seed/suite/model pickers + advanced gate fields),
  live round-cap control (add/stop via `/api/control`), "Add rounds" additive resume (replays `launchJson`),
  and multi-store switching across `mutator.db` files (`server.js`, `home.js`). `run.mjs` wraps it: `--real`
  (real `claude` vs zero-spend **fakes**), `--serve/--no-serve`, `--data-dir`, and it passes all loop flags
  straight through.
- **The control condition exists but is unused.** `evaluate()` supports a `control` cell — no skill copied
  in (`evaluate.js:95`, `assembled[c] ?? assembled.control`) — but the loop hardcodes `conditions: ['skill']`
  (`loop.js:242`, `:265`). **Feature C is what finally turns it on.**
- **Run identity + fresh-run nonce.** `deriveRunId` hashes `{suite, holdout, models, replicates, weights,
  seedHash, nonce}` (`loop.js:93-97`); the "New run" launcher injects a `nonce` for a deliberate fresh run,
  folded in **only when present** so legacy ids are stable. **B** (§3.4) extends this pattern.

Every feature below is opt-in and additive over this; with all three off, the briefing, the score, the run
id, and the dashboard are byte-identical to today (§7).

## Table of contents

1. [Why v3](#1-why)
2. [Feature A — the mutation-strategy channel](#2-strategy)
3. [Feature B — selectable scoring profiles (method-derived objectives)](#3-profiles)
4. [Feature C — the no-skill floor (control reference line)](#4-floor)
5. [How the features interact](#5-interact)
6. [Config, CLI & launcher surface](#6-surface)
7. [Backward compatibility](#7-compat)
8. [Implementation sequencing](#8-seq)
9. [Verification plan](#9-verify)
10. [Risks & mitigations](#10-risks)
11. [Rejected alternatives & open decisions](#11-rejected)

---

## 1. Why v3 <a id="1-why"></a>

Three gaps in the current mutate step + reporting:

1. **No "how to mutate well" channel.** The agent is told *what to optimize* (the objective) and *what's been
   tried* (the change history), and — on a critic retry — *what it just broke* (the `--feedback` complaint).
   It is never told *how to make good changes* in general. A learned, cross-run mutation policy has nowhere
   to enter its context. → **Feature A.**

2. **The objective is hardcoded and can silently disagree with the score.** The agent-facing objective prose
   is **two** string literals — the multi- and single-model branches of `renderForAgent` (`loop.js:106-123`)
   — while the *actual* value function is the config-weighted composite in `score.js:34-38`. The value
   function is encoded **twice, independently**: set `wCost = 0` and the scorer stops pricing cost, but the
   agent is still told to minimize it. → **Feature B.**

3. **The eval score is absolute, with no frame of reference.** A skill scoring `eval = 0.928` looks strong —
   but if the bare agent with *no skill* already scores 0.85 on the same tasks, the skill adds only 0.078.
   The optimization curve shows the skill climbing without showing what it climbs *above*, so you can't see
   whether you are optimizing real skill contribution or riding base-agent capability (or whether the suite
   even needs the skill). The `control` condition that would answer this exists in the evaluator but is never
   run. → **Feature C.**

---

## 2. Feature A — the mutation-strategy channel <a id="2-strategy"></a>

A **static, cross-run policy document** ("how to mutate well") injected into the mutator agent's context,
distinct from the per-round change-history briefing and from the per-retry critic complaint. It is the slot a
distilled mutation policy lands in (the policy itself — e.g. mined from the `attempts` table — is out of
scope here; v3 only consumes a file).

**It rides the existing briefing — no new agent flag.** The mutator bin already takes **two** inputs:
`--history` (the briefing `renderForAgent` writes) and `--feedback` (the critic's in-round complaint on a
broken-reference retry, `mutate.js:36-42` / `claude-mutator.mjs`). The strategy is a *third kind* of
information but belongs with the **first**: it is static cross-run policy, kin to the objective, not a
per-retry correction. So fold it into the briefing rather than plumb a third flag through `mutate.js` and the
agent bin. One fewer file, one fewer flag — and because the briefing is re-handed on **every** critic retry
(`loop.js:373` re-renders it; the retry loop re-invokes `mutate` with the same `historyFile`,
`loop.js:382-395`), the policy stays in view even while the agent is fixing references.

**`renderForAgent` gains a `strategy` input** and emits a section **right after the `# Objective` block
(after the multi/single-model branch, `loop.js:106-123`), before the incumbent scores (`:124`)** — reading
order: *the goal → how to pursue it → where you are → what's been tried*. The current signature is positional
multi-model machinery; A (and B) add an options bag rather than disturb it:

```js
function renderForAgent(attempts, incumbent, incumbentByModel, models, { profile, strategy } = {}) {
  const L = [];
  L.push("# Objective");
  // …multi/single-model framing assembled from profile.terms (Feature B)…
  if (strategy) {
    L.push("");
    L.push("# Mutation strategy (how to make good changes)");
    L.push(strategy);                        // Feature A — the static policy, verbatim
  }
  // …# Current skill scores (filtered to profile.terms) … # Change history … closing instruction
}
```

**Loaded once, threaded in.** Read `strategyFile` (CLI `--strategy <file>` or `cfg.score.strategyFile`)
**before** the round loop (alongside the other resolved knobs, ~`loop.js:196`) — it is static for the run, so
there is no need to re-read each round even though the briefing is re-rendered each round at `loop.js:373`:

```js
const strategy = strategyFile ? fs.readFileSync(strategyFile, "utf-8") : "";
// in the loop (loop.js:373):
fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), incumbent, incumbentByModel, models, { profile, strategy }));
```

Empty / absent `strategyFile` → no section emitted → today's briefing exactly (§7). **A is unaffected by
multi-model and by the critic-retry loop** — it is a pure insertion into a file both already consume.

---

## 3. Feature B — selectable scoring profiles (method-derived objectives) <a id="3-profiles"></a>

A **scoring profile** is the single source of truth for one optimization target. It owns three things that
today live in two places and can drift apart:

1. **the scalar reduction** — how raw `{eval, cost, steps}` means collapse to one number;
2. **the term priority** — the per-term ordering the agent reads ("eval first, then cost, then steps");
3. **the displayed terms** — which score lines appear in `# Current skill scores` and in each attempt's
   delta line.

> **Key observation — the math is already general.** `score.js`'s linear `composite()` (`score.js:34-38`)
> expresses every built-in profile below by zeroing weights. pure-eval is `{wCost:0, wSteps:0}`; eval+steps
> is `{wCost:0, wSteps:w}`; eval+cost is `{wCost:w, wSteps:0}`. So **the scalar code does not change** for the
> linear profiles. What is new is (a) a *named selector* mapping to a weight preset, (b) `renderForAgent`
> *deriving* the objective + which score/delta lines to show from the profile instead of hardcoding them, and
> (c) an optional `score(raw, ref)` hook so non-linear profiles (lexicographic, threshold-gated) can be added
> later without touching `composite()`.

### 3.1 [MM] The objective splits: run-level frame vs profile-level priority

The shipped `# Objective` text is **two** hardcoded literals (`loop.js:106-123`): a multi-model branch
("…MAXIMIZE a composite score AVERAGED across N eval models … the KEEP/REJECT gate is the AVERAGE composite…")
and a single-model branch — and **both** hardcode the term priority "(1) eval; (2) COST; (3) STEP COUNT".
Those are *two different concerns* tangled into one string:

- **the averaging frame** — "one model" vs "averaged across N models, gate = the average" — is a property of
  the *run configuration* (`models.length`), **not** of the scoring profile. It stays in `renderForAgent`.
- **the term priority** — which of eval/cost/steps count and in what order — is *exactly* what a profile
  selects. It moves onto the profile.

So a profile carries only `objective` (the term-priority sentence, model-count-agnostic) and `terms`;
`renderForAgent` wraps it in the averaging frame when `models.length > 1`, building the priority clause from
`profile.terms` instead of the hardcoded "eval/COST/STEP COUNT". This is **stronger** than the original v3
(which swapped one fully-baked string): the single source of truth for *term priority* is the profile, and
the single source of truth for *how the gate aggregates models* stays where the model count lives. Set
`pure-eval` under two models and the agent is told "average eval across both models; cost and steps don't
count" — neither concern leaks the other's wording.

### 3.2 Built-in profiles

| id | reduction | objective (term priority shown to agent) | displayed terms |
|---|---|---|---|
| `pure-eval` | `eval` | "Maximize the eval score. Cost and step count do **not** count — ignore them." | eval |
| `eval-cost` | `eval − wCost·cost/seed` | "Maximize eval first; among eval-neutral changes prefer the **cheaper** one. Step count is ignored." | eval, cost |
| `eval-steps` | `eval − wSteps·steps/seed` | "Maximize eval first; among eval-neutral changes prefer **fewer steps**. Cost is ignored." | eval, steps |
| `composite` *(default)* | `eval − wCost·cost/seed − wSteps·steps/seed` | "Maximize eval first (most important), then lower **cost**, then fewer **steps**." | eval, cost, steps |

### 3.3 Where it plugs in

- **New `scripts/profiles.js`** — the registry: `PROFILES[id] = { id, label, weights?, score?, objective,
  terms }`. The four linear built-ins carry `weights` presets; the `composite` profile takes `wCost`/`wSteps`
  from `cfg.score` (so today's tunable weights still apply). A profile may instead carry a `score(raw, ref)`
  function for non-linear targets — `composite()` is then bypassed for that profile.
- **`score.js`** — `scoreEvaluation(db, cfg, evalId, ref, profile)` (today's 5th arg is `weights`,
  `score.js:42`): if `profile.score`, call it; else call the existing `composite(raw, ref, profile.weights)`.
  Same raw means (`rawScores`, `score.js:23` — already filters `condition === 'skill'`, so unaffected) feed
  both. The returned record keeps `{eval, cost, steps, composite}` so the DB `attempts` schema (v2 §5) is
  unchanged — `composite` is just "the active profile's scalar."
- **[MM] `loop.js` — `scoreAcrossModels` (`loop.js:285-292`)** is the choke point: it loops the selected
  models, calling `scoreEvaluation(db, cfg, evalId, refByModel?.[m] ?? {cost:1,steps:1}, weights)` per model
  (`:289`) and reducing via `averageScores`. Change that one call to pass `profile` instead of `weights`;
  everything per-model and the averaging are untouched (the in-memory `refByModel` still feeds it). Resolve
  the profile **once** from `--score-method <id>` / `cfg.score.method` near the other knobs (~`loop.js:196`),
  and thread it: into `scoreAcrossModels`, into `renderForAgent`'s options bag (for `profile.objective` +
  `profile.terms`), and into `deriveRunId` (§3.4). The KEEP/REJECT test stays byte-identical — `const
  accepted = deltas.composite > minImprovement` (`loop.js:428`) — because `composite` is now the profile's
  scalar (averaged across models).
  - *Linearity caveat.* `averageScores` (`loop.js:57-64`) and its comment rely on "mean of per-model
    composites == composite of per-model means," which holds **only for linear profiles**. For a non-linear
    `score()` hook the gate is simply "mean of the per-model profile scalars" — still a coherent gate, but
    the equivalence note no longer applies. Flag it in the comment when the hook lands; the four shipped
    profiles are all linear, so nothing changes now.

**`renderForAgent` filters score/delta lines to `profile.terms`** — the incumbent score block
(`loop.js:124-140`) and each attempt's delta line (`:151-153`) emit only the active terms. Under `pure-eval`
the briefing shows only the eval line and only the eval delta, so the agent is never shown (and never told to
chase) a metric that is not in the score. The per-model breakdown block (`loop.js:132-139`) filters to the
same terms.

### 3.4 [MM] Fold the method into the run identity — without rehashing existing runs

`deriveRunId` (`loop.js:93-97`) already hashes `{suite, holdout, models, replicates, weights, seedHash,
nonce}`. Runs under different scoring methods are not comparable (different units, different seed
normalization), so a method switch must start a **fresh run row**, never resume an incompatible one.

**But naively adding `method` to the identity object would change the hash of every existing run** (they all
predate the field), breaking resume for them and violating §7. Mirror the existing `nonce` pattern (folded in
**only when present**, so legacy ids are unchanged): fold `method` in **only when it is not the default
`"composite"`**.

```js
const identity = { suite, holdout, models: [...models].sort(), replicates, weights, seedHash };
if (nonce) identity.nonce = nonce;
if (method && method !== "composite") identity.method = method;   // v3
```

So a `composite` run keeps its exact current id (back-compat), while a `pure-eval` run gets its own id and
can never collide with a hand-zeroed `composite` run. (The method must therefore also ride `launchJson` so
"Add rounds" replays it onto the same id — §6.)

---

## 4. Feature C — the no-skill floor (control reference line) <a id="4-floor"></a>

Evaluate the suite **with no skill copied in** — the `control` condition the evaluator already supports
(`evaluate.js:95`) but the loop never requests — to get a genome-independent **control eval**: what the bare
agent scores on these tasks with no skill at all. The dashboard's optimization curve then carries it as a
flat reference line, and the visible gap between the per-round skill-eval and that line *is the skill's
contribution*.

> **[NAME] It is called the "no-skill floor", not the "baseline".** The dashboard already uses **baseline**
> to mean **round 0 / the seed genome** (`run.js:81` "the optimization baseline", `:105`/`:110` "seed
> baseline", `server.js:496` `baselineEval`) — and even renders the seed's comparison bars in the *control*
> color (`var(--control)`, `bar-control` in `run.js`). Shipping a second, unrelated "baseline" that is the
> *actual control condition* would put two "baselines" and a literal control-vs-seed color clash on one run
> page. So v3's quantity is the **no-skill floor** in all UI/report copy, and its stored column is
> **`runs.control_eval`** (not `baseline_eval`, which would read as the seed next to `server.js`'s
> `baselineEval`).

**It is report-only — `eval` is unchanged.** The optimized quantity stays the **raw skill score**; v3 does
**not** switch to `skill − control`. This is deliberate and consistent with the held-out decision in
[[mutation-loop-design]] ("control is ignored — eval is the raw skill score, not skill−control"). The floor
is a *reference signal* you read, exactly like the held-out gap: its value is letting you *see* how much the
skill adds (and whether the suite discriminates at all), not changing what the hill-climb chases. Gating or
scoring on `skill − control` is the [rejected alternative](#11-rejected).

**Evaluated once, not per round — because control is genome-independent.** With no skill copied, the result
does not depend on the candidate, so the floor is fixed for the whole run. Compute it at **round 0 by
evaluating the seed with `conditions: ['skill','control']`** instead of `['skill']`.

### 4.1 [MM] The floor is per-model, averaged for the curve

Control is genome-independent but **still model-dependent** — haiku's no-skill score ≠ sonnet's — and every
eval model is weighted equally (there is no primary). Round 0 already evaluates the seed on *every* selected
model (`scoreAcrossModels(seedHash, suite, null)`, `loop.js:322`). So:

- `ensureEvaluated` (`loop.js:223`) hardcodes `conditions: ["skill"]` in **two** spots — the
  `insertEvaluation({…, conditions: ["skill"]})` at `:242` and the `evaluate({…, conditions: ["skill"]})` at
  `:265`. Thread a `conditions` parameter through it (default `["skill"]`); the round-0 seed path passes
  `["skill","control"]` for **each** model when the floor is on.
- The control cells live **inside each model's seed evaluation** — the `cells` PK is `(eval_id, condition,
  task, replicate)` (v2 §5; `db.js:75-89`), so skill and control cells coexist under one `evalId` per model.
  `score.js`'s `rawScores` already filters `condition === 'skill'` (`score.js:24`), so **the skill score is
  completely unaffected**; a new reader `controlScore(db, cfg, evalId)` filters `condition === 'control'` and
  returns that model's control mean eval. (The dashboard's live seed-card mean is also skill-only —
  `evalRollup`'s `evalSoFar` filters `condition === 'skill'`, `server.js:154` — so the added control cells
  animate in the round-0 card **without** skewing its displayed eval.)
- Compute the per-model control mean for every model's seed eval, then **average across models** for the
  single stored number — comparable to the curve's averaged eval (§4.3). Keep the per-model values for the
  report's breakdown (open decision §11.5 covers per-model error bars).
- **Cost:** `+ (tasks × replicates)` control cells **per model**, **once** for the whole run (e.g. 30 cells
  per model for `clean-train`'s 6×5), not per round. Off the hot loop entirely.

### 4.2 [MM] Resume top-up — a cached skill-only seed must gain control cells

`db.completeEvaluation` keys on `(genome, suite, split, model, replicates)` — **not** on `conditions`
(`db.js:357`). So a seed evaluation that a prior, floor-**off** run already completed `['skill']`-only is
returned as a **pure cache hit with no control cells**. Enabling `--floor` on a resumed (or re-derived) run
would then read an empty control set.

Handle it with a small **top-up**: when the floor is on and the seed eval is already complete, seed the
missing `control` cells onto that `evalId` and run only them (the `skill` cells cache-hit, never re-run).
Concretely, an `ensureControlCells(evalId, seedDir, suite, mdl)` helper that (a) inserts `control` cells
`pending` if absent, (b) calls `evaluate(...)` with `conditions:['control']` and a `skip` list of the
already-complete skill cells, (c) `finishEvaluation`. This preserves "evaluate the floor once" and never
re-spends on skill. (On a fresh run the simpler path — round 0 requests both conditions up front — already
covers it; the top-up only matters for turning the flag on over an existing run, which the "Add rounds"
additive resume makes a real path.)

### 4.3 [AXIS] The curve plots composite — give it an eval series for the floor to sit under

The optimization curve (`components.js:102`, `curve()`) plots a **single** series — the **average composite**
per round (`pts.filter(a => a.composite != null)`, `p.composite` at `:122`/`:125`) — and the home page feeds
it only `attempts`, with no reference line (`home.js`). The floor is an **eval-space** quantity; drawing it on
the composite axis is exactly what §10 forbids, so there is nothing for it to sit under yet.

Reconciliation: **add a second per-round series — `eval` — to `curve()`**, and draw the flat floor line
against *that* series. The data is already present (each attempt row carries `eval`, `cost`, `steps`,
`composite`; `runDetail` ships the whole row, `server.js:186-211`), so this is a view-only change. The flat
line has a ready helper: `charts.js:24` already ships `zigzagLine(...)`, described as "a distinct texture for
a flat reference series (e.g. the seed baseline)" — currently **dead code** (zero call sites); the floor is
its first user. (Note the helper's own comment is the [NAME] clash in miniature: "seed baseline" again means
round 0, not control.) Two wiring points beyond the API: `curve()` must accept the floor value, and `home.js`
must pass `run.control_eval` to it. Eval and composite share the same ~0..1 range (`composite = eval −
wCost·~1 − wSteps·~1`), so the eval line, the composite line, and the flat floor line coexist on one y-axis
cleanly. The floor pairs with the **eval** line only — honoring the "never on the composite axis" rule, now
that an eval line exists to pair with.

*(The run-analysis page (`run.js`) already draws a "round vs seed baseline" comparison — a different
reference. The no-skill floor is naturally a third bar/series there too, but the primary surface is the home
curve; the run-page comparison is an optional follow-on.)*

### 4.4 Stored on the run, surfaced to the curve — with its own writer

Add a nullable `runs.control_eval REAL` column (the only schema touch in v3 — via the same
`try { ALTER TABLE runs ADD COLUMN … } catch {}` migration pattern as `models`/`launch_json`/`rounds_target`
at `db.js:117-128`). **It needs its own writer now.** The live code dropped the persisted normalization
references — `runs.ref_cost`/`ref_steps` and `db.updateRunRef` are gone, and `refByModel` is derived
in-memory on every start/resume (`loop.js:309-312`, `:334-337`) — so there is **no post-seed run-row write to
piggyback on** (the original v3 set the floor "alongside ref_cost/ref_steps in `updateRunRef`"; that path no
longer exists). Add a one-line `db.setRunControl(runId, controlEval)` (`UPDATE runs SET control_eval = ?`,
sibling to `startRun` at `db.js:155-179`) and call it in the round-0 block right after the seed is scored
(`loop.js:322-325`). `control_eval` is genome-independent, so on a plain resume it is already persisted — no
recompute; only the §4.2 top-up path (flag first turned on over an existing run) recomputes it. The run-detail
API (`runDetail`, `server.js:186`) already returns the whole run row, so `control_eval` rides along to the
SPA; `enrichRun` (`server.js:131`, the list view) can surface it too. The console report prints it:

```
no-skill floor (control, avg across models): eval 0.612
  seed skill adds      +0.316   (eval 0.928)
  champion skill adds  +0.341   (eval 0.953)
```

**Opt-in, off by default** — honoring v2's "control is not a default" stance. A `--floor` flag /
`cfg.floor: true`. Off → no control cells, no `control_eval`, no extra spend, no curve change (§7). This is
the concrete resolution of v2 open-decision §14.2: ship control as a **floor reference line** (not the
deferred skill−control diagnostic panel, which can still come later).

---

## 5. How the features interact <a id="5-interact"></a>

All three are independent inputs — to `renderForAgent` (A, B), to the score (B), and to the dashboard/report
(C) — so they compose. Final briefing order is unchanged by C (the floor is dashboard/report-side, not in the
agent's briefing — see open decision §11.4):

```
# Objective                      ← Feature B: profile term priority, wrapped in the [MM] averaging frame
# Mutation strategy …            ← Feature A (static policy, if any)
# Current skill scores …         ← filtered to profile.terms (Feature B); avg + per-model both filtered
# Change history …               ← per-attempt deltas filtered to profile.terms (Feature B)
<closing one-change instruction>
```

This briefing is what the critic-retry loop re-hands the agent each try, so A's strategy and B's
profile-derived objective persist across in-round reference fixes.

Three couplings worth respecting:

- **A ↔ B.** A distilled strategy is implicitly tied to the profile it was distilled under — heuristics that
  help `pure-eval` (spend freely for any eval gain) differ from cost-sensitive ones (delete before adding).
  Pair them: name strategy files by profile (`strategy.pure-eval.md`) or keep a profile→strategy map in
  config. Mixing a cost-sensitive strategy into a `pure-eval` run is not a bug, but it feeds the agent advice
  the score won't reward.
- **B ↔ C [AXIS].** The floor is an **eval-space** quantity, and every profile shows the `eval` line, so the
  floor pairs with the eval series under *any* method. Draw it only against the eval series added in §4.3 —
  never on the composite series (its units shift per profile, §10).
- **[MM] B ↔ models.** The profile selects term priority; the model count selects the averaging frame. They
  are orthogonal and compose (§3.1): `pure-eval` × 3 models → "maximize eval averaged across 3 models; cost
  and steps don't count."

C also pairs naturally with the **held-out** report: both are report-only reference signals (one says "how
much does the skill add over nothing," the other "does the gain transfer"), neither gates the hill-climb.

---

## 6. Config, CLI & launcher surface <a id="6-surface"></a>

`config.json` `score` block gains `method` and an optional `strategyFile`; a top-level `floor` toggles C:

```json
"floor": false,
"score": {
  "method": "composite",
  "wCost": 0.1,
  "wSteps": 0.02,
  "minImprovement": 0.0,
  "strategyFile": null
}
```

These merge through `loadConfig` (`config.js:76-83`, which already deep-merges the `score` block over
`DEFAULTS.score` at `config.js:47` — add `method`/`strategyFile` there; add `floor: false` to `DEFAULTS`).

**CLI (`loop.js`)** — parallel to the existing `--w-cost` / `--replicates` overrides, added to the usage
string at `loop.js:171` + the header-comment synopsis at `loop.js:25-29`:

- `--score-method <id>` → `cfg.score.method` (default `"composite"`; the `composite` profile reads
  `wCost`/`wSteps` from the same block, so existing weight tuning is untouched).
- `--strategy <file>` → `cfg.score.strategyFile`.
- `--floor` → `cfg.floor`.

`minImprovement` stays in the active profile's scalar units (see §10). `run.mjs` passes loop flags straight
through (it already forwards `--w-cost` etc.), so these reach `loop.js` with **no `run.mjs` change** — only
documenting them in its `--real`/`--serve` synopsis.

**Launcher / dashboard surface.** The home-page launch drawer's *advanced* section already exposes the gate
knobs (`wCost`, `wSteps`, `minImprovement`); `server.js`'s `startLaunch` assembles the `run.mjs` argv from
those fields. Add three controls there: a **score-method dropdown** (the four profile ids), a **strategy-file
path field**, and a **no-skill-floor checkbox** — each mapping to the flag above.

**[MM] Replay (`launchJson`, `loop.js:306`).** "Add rounds" / additive resume replays a run's exact spec
(`additiveSpec`, `server.js`). Add all three new knobs to `launchJson` so a resumed run reproduces the
briefing and the floor. But only **`method`** enters `deriveRunId` (§3.4) — `floor` and `strategyFile` do
**not** change the run identity (the floor only adds control cells + a report line; the strategy only changes
the briefing text, never the genome or the score). So switching `--score-method` forks a new run; toggling
`--floor` or `--strategy` resumes the same one. (Each lives in the **active store**'s `mutator.db`; a method
fork is a new run row within that store, visible after a store switch like any other.)

---

## 7. Backward compatibility <a id="7-compat"></a>

- **Defaults reproduce current behavior exactly.** `method=composite` + config weights → same objective prose
  (both the single- and multi-model branches, now assembled from `composite`'s terms but byte-identical to
  the current literals), same eval/cost/steps lines, same composite math, same KEEP/REJECT, same numbers in
  the parity check (seed eval 0.928, same champion). `floor=false` → no control cells, no `control_eval`, no
  curve change, no extra spend.
- **[MM] `deriveRunId` is byte-stable for existing runs.** `method` is folded in only when ≠ `"composite"`
  (§3.4), so every existing run id is unchanged and resumes / "Add rounds" as before.
- **No `strategyFile` → no strategy section.** With all three features unset the briefing is byte-identical
  to today (single- and multi-model alike), including across critic retries.
- **`renderForAgent` signature changes** (adds a trailing `{ profile, strategy }` options bag), but it is
  internal to `loop.js` — no external caller; the mutate bin's `--history`/`--feedback` contract is
  unchanged. The genome hashing and `attempts`/`cells` semantics are untouched; the only schema change is the
  **nullable** `runs.control_eval`, which old rows (and other stores) simply leave `NULL`.

---

## 8. Implementation sequencing <a id="8-seq"></a>

Each step verifiable on the **fakes** (`run.mjs` default — deterministic, zero spend).

```
1  profiles.js        registry of the 4 built-ins; `composite` reads cfg.score.{wCost,wSteps}. Pure data + the
                      objective strings + a `terms` list per profile; optional `score(raw,ref)` hook unused yet.
2  score.js           scoreEvaluation's 5th arg becomes a profile; dispatch profile.score ?? composite(raw,ref,
                      profile.weights). Add controlScore(db,cfg,evalId) filtering condition==='control'. Raw
                      means unchanged.
3  loop.js resolve     --score-method / cfg.score.method -> profile (~loop.js:196). [MM] scoreAcrossModels
                      passes profile (not weights) at :289. [MM] fold method!=='composite' into deriveRunId.
4  renderForAgent      add { profile, strategy } bag. [MM] assemble # Objective = averaging frame (models.length)
                      + profile.objective; filter score + delta lines (avg AND per-model) to profile.terms;
                      insert the strategy section after Objective. KEEP/REJECT (:428) reads the profile scalar.
5  strategy load       --strategy / cfg.score.strategyFile; read once before the loop; thread into renderForAgent
                      (rides the briefing the critic-retry loop already re-hands the agent).
6  floor (C)           --floor / cfg.floor. ensureEvaluated gains a conditions param; round-0 seed eval uses
                      ['skill','control'] PER MODEL. controlScore per model -> average. runs.control_eval column
                      (try/catch ALTER) set via NEW db.setRunControl after seed — ref_cost/ref_steps + updateRunRef
                      are gone, so nothing to piggyback; ensureControlCells top-up for a cached skill-only seed.
7  dashboard + curve   runDetail/enrichRun surface control_eval (already ship the run row). curve() gains an eval
                      series [AXIS] + a flat floor line via the existing charts.js zigzagLine; home.js passes
                      run.control_eval to curve(). Report prints floor + adds.
8  launcher + config   config.json floor + score.method/strategyFile; loop.js usage + run.mjs synopsis; launchJson
                      carries all three (only method in deriveRunId). Add score-method dropdown / strategy path /
                      floor checkbox to the home launch drawer (server.js startLaunch argv). Rename stray "baseline"
                      copy that means the floor [NAME].
```

Spine 1→2→3→4 is the value function; 5 (strategy) and 6–7 (floor) are independent and can land in any order;
8 is the launcher/UI surface for whatever landed.

---

## 9. Verification plan <a id="9-verify"></a>

On the fakes (`run.mjs` without `--real` — deterministic, zero spend):

- **Default parity.** `method=composite`, no strategy, `floor=false` → reproduces current behavior exactly
  (objective prose in **both** the single- and multi-model branches, displayed terms, numbers, champion
  hash, KEEP/cost-KEEP/REJECT sequence; no control cells; identical run id; "Add rounds" still resumes).
- **pure-eval (single + [MM] multi).** Briefing `# Objective` says eval-only; under >1 model it still names
  the averaging frame ("averaged across N models") but drops cost/steps from the priority clause.
  `# Current skill scores` shows **only** eval (avg and per-model); each attempt's delta line shows **only**
  eval. A change that raises cost/steps but leaves eval flat is **KEPT**. `composite` column == raw eval.
- **eval-cost / eval-steps.** Objective names exactly the two active terms; the dropped term appears in
  neither the score lines nor the deltas; a regression on the dropped term does not trigger REJECT.
- **Strategy injection.** With a `strategyFile`, its contents appear verbatim under `# Mutation strategy`,
  positioned after the `# Objective` block; the section survives a critic-retry (the re-handed briefing still
  carries it); empty/unset → section absent.
- **Floor ([MM] + [AXIS]).** With `--floor`: **each model's** seed evaluation carries `condition='control'`
  cells; `control_eval` equals the cross-model average of their control means; the **skill**
  eval/composite/champion are **identical** to the same run without `--floor` (control is ignored in
  scoring); the round-0 seed card's displayed eval is unchanged (control cells don't skew it); the curve API
  returns `control_eval`; `curve()` renders an eval series and a flat `zigzagLine` floor beneath it; the
  console prints the floor + per-skill "adds +Δ" lines.
- **Floor resume top-up.** A run evaluated skill-only, then "Add rounds" with `--floor`, adds control cells
  to the existing seed `evalId` and runs **only** them (skill cells cache-hit, no re-spend); `control_eval`
  is then populated.
- **Run identity ([MM]).** Switching `--score-method` to a non-default produces a **different** run id;
  `--score-method composite` (or unset) keeps the existing id and resumes. `--floor` and `--strategy` do
  **not** change the run id.

---

## 10. Risks & mitigations <a id="10-risks"></a>

- **Prose/score drift re-emerging.** The whole point of B is one source of truth — if anyone later hardcodes
  the term priority again, the bug returns. → keep the priority text **on the profile**, asserted in a test
  that the rendered priority clause equals `profile.objective` for each built-in (in both model-count frames).
- **[MM] Two concerns re-tangling in `# Objective`.** The averaging frame (run-level) and the term priority
  (profile-level) must stay separable (§3.1) — if a future edit bakes terms back into the multi-model branch,
  `pure-eval × multi-model` silently re-acquires cost/steps wording. → assemble the priority clause from
  `profile.terms` in *one* place that both branches call.
- **`minImprovement` means different strictness per method.** It is in the active scalar's units: under
  `pure-eval` it gates raw eval points; under `composite` an eval−weighted quantity. → document it; consider
  a per-profile default (open decision §11.2).
- **[AXIS] Floor drawn on the wrong axis.** The existing curve is composite; the floor is eval. → add the
  eval series (§4.3) and bind the floor line (the `zigzagLine` helper) to it; never draw the floor against
  the composite series, whose units shift per profile.
- **[NAME] "baseline" overload.** The dashboard already means "seed" by baseline (incl. `zigzagLine`'s own
  comment). → the floor uses its own word ("no-skill floor") and column (`control_eval`); audit
  `run.js`/`server.js` copy so the two never collide on one screen.
- **[MM] Floor cost / staleness.** Control adds `tasks × replicates` cells **per model**. → once per run,
  opt-in, off the hot loop. It is keyed to each model's seed evaluation (model/replicates), so a
  model/replicate change re-derives it (no stale carry-over); `control_eval` is per-run, per-store, not
  global.
- **Temptation to optimize `skill − control`.** Drawing the gap invites gaming it. → C is *report-only* by
  construction (eval stays raw skill score); the gap is a lens, not a target. Stated in §4 and §11.
- **Strategy mismatched to method.** §5 — advice the score won't reward. → pair strategy files to profiles by
  name/config; not enforced, but documented.

---

## 11. Rejected alternatives & open decisions <a id="11-rejected"></a>

**Rejected**

- **Make weights selectable but leave the objective prose hardcoded.** The minimal change — but it preserves
  the exact silent-disagreement bug v3 exists to kill (agent told to optimize a term the score dropped).
- **A free-form `weights` vector in config, no named profiles.** Works for the linear cases but leaves the
  term-priority prose, the displayed-terms list, and any non-linear reduction with nowhere to live. The
  registry is precisely that home.
- **[MM] Put the whole `# Objective` string on the profile (model-count and all).** Tempting for "one string,
  one source" — but it forces every profile to re-encode the multi-vs-single averaging frame, which is a
  run-config property, not a scoring property. Splitting frame (renderer) from priority (profile) keeps each
  concern single-sourced (§3.1).
- **A `--strategy` flag plumbed through `mutate.js` + `claude-mutator.mjs`.** The agent bin already takes
  **two** inputs (`--history`, `--feedback`); a third flag is more plumbing for a *static* file the briefing
  already carries on every (incl. retried) invocation. Folding the policy into the briefing (§2) is strictly
  less code for the same result.
- **Score on `skill − control` (make the floor the zero-point).** Tempting — it directly rewards skill
  *contribution*. Rejected for the reason [[mutation-loop-design]] already settled: control roughly doubles
  every evaluation's cost (a control cell per skill cell, *every round*, **per model**, not once), and a noisy
  per-round control estimate adds variance to the very signal the greedy keep/reject depends on. The raw skill
  score is the cheaper, lower-variance target; the floor stays a once-per-run reference line.
- **[AXIS] Overlay the floor on the existing composite curve.** The curve is composite, the floor is eval,
  and the units don't match. Adding an eval series (§4.3) is the honest fix.

**Open decisions**

1. **Non-linear profiles** — strict lexicographic ("eval first, break exact ties by steps") or threshold-gated
   ("count steps only once eval > 0.9"). The `score(raw, ref)` hook admits them; ship the four linear profiles
   first and add these only if a real run wants them. ([MM] note: `averageScores`'s linearity equivalence does
   not hold for these — the gate becomes the mean of per-model scalars, §3.3.)
2. **Per-profile `minImprovement`** — give each profile its own KEEP bar (in its own units) vs. one global
   knob. (Lean: per-profile default, global override.)
3. **Auto-distilled, profile-tagged strategies** — generate the §2 policy by mining the `attempts` table per
   profile, so `strategy.<method>.md` is produced, not hand-written. The `attempts` table now also records the
   critic-retry notes (broken-reference fixes), which is signal for "what edits go wrong." Out of scope for
   v3; the consumer side (the strategy channel) is built here so the producer can land later.
4. **Floor in the agent briefing** — show the skill−control gap to the *mutator agent* (so it knows its
   headroom over nothing) vs. keep it dashboard/report-only. (Lean: report-only for now — putting the gap in
   front of the agent invites it to optimize the gap, which §4 explicitly is not the target.)
5. **[MM] Per-model floor & confidence** — `control_eval` stores the cross-model average. Whether to surface
   per-model control lines (the seed evaluation already computes them) and/or error bars on "how much the
   skill adds" is deferred; raise control replicates independently only if the gap is read as significant near
   zero. (Lean: store the average + keep the per-model means for the report; revisit bars on demand.)
