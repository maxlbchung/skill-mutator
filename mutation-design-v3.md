# Skill Mutator — Design v3: a mutation-strategy channel, selectable scoring profiles, a no-skill baseline

Three small, independent changes to what the mutator agent is **told**, to what "better" **means**, and to
what the run is **measured against**. The first two reduce to inputs of `renderForAgent()` and the score
function; the third turns on the `control` condition the v2 evaluator already supports and draws it as a
reference line. Nothing in the evaluator core, DB schema (beyond one nullable column), genome store, or
sandbox moves.

> Additive over [v2](./mutation-design-v2.md). v2 made the mutator self-contained (its own stateless
> evaluator, one SQLite DB, a native dashboard, a swappable sandbox). v3 leaves all of that intact and
> changes only the **mutate step's prompt inputs**, the **score → objective coupling**, and the
> **dashboard's frame of reference**. Feature C also resolves v2 open-decision §14.2 (control as a
> dashboard feature).

## Table of contents

1. [Why v3](#1-why)
2. [Feature A — the mutation-strategy channel](#2-strategy)
3. [Feature B — selectable scoring profiles (method-derived objectives)](#3-profiles)
4. [Feature C — the no-skill baseline (control reference line)](#4-baseline)
5. [How the features interact](#5-interact)
6. [Config & CLI surface](#6-surface)
7. [Backward compatibility](#7-compat)
8. [Implementation sequencing](#8-seq)
9. [Verification plan](#9-verify)
10. [Risks & mitigations](#10-risks)
11. [Rejected alternatives & open decisions](#11-rejected)

---

## 1. Why v3 <a id="1-why"></a>

Three gaps in v2's mutate step + reporting:

1. **No "how to mutate well" channel.** The agent is told *what to optimize* (the objective) and *what's
   been tried* (the change history), but never *how to make good changes*. A learned mutation policy has
   nowhere to enter the agent's context. → **Feature A.**

2. **The objective is hardcoded and can silently disagree with the score.** The agent-facing objective prose
   ("priority eval > cost > steps") is a string literal in `renderForAgent` (`loop.js:69-74`), while the
   *actual* value function is the config-weighted composite in `score.js:34-39`. The same value function is
   encoded **twice, independently** — set `wCost = 0` and the scorer stops pricing cost, but the agent is
   still told to minimize it. → **Feature B.**

3. **The eval score is absolute, with no frame of reference.** A skill scoring `eval = 0.928` looks strong —
   but if the bare agent with *no skill* already scores 0.85 on the same tasks, the skill adds only 0.078.
   The optimization curve shows the skill climbing without showing what it is climbing *above*, so you can't
   see whether you are optimizing real skill contribution or riding base-agent capability (or whether the
   suite even needs the skill). → **Feature C.**

---

## 2. Feature A — the mutation-strategy channel <a id="2-strategy"></a>

A **static, cross-run policy document** ("how to mutate well") injected into the mutator agent's context,
distinct from the per-round change-history briefing. It is the slot a distilled mutation policy lands in
(the policy itself — e.g. mined from the `attempts` table — is out of scope here; v3 only consumes a file).

**It rides the existing `--history` pipe — no new agent flag.** Rather than add a `--strategy` flag through
`mutate.js` and `agents/claude-mutator.mjs`, fold the policy into the briefing the loop already writes. The
agent bin is unchanged; only `renderForAgent` and the loop that calls it change. One fewer file, one fewer
flag, and the policy reaches the agent through a path that already works.

**`renderForAgent` gains a `strategy` parameter** (`loop.js:66`) and emits a section **right after
`# Objective`, before the incumbent scores** — reading order: *the goal → how to pursue it → where you are
→ what's been tried*.

```js
function renderForAgent(attempts, incumbent, { objective, terms, strategy }) {
  const L = [];
  L.push("# Objective");
  L.push(objective);                         // Feature B (was the hardcoded paragraph)
  if (strategy) {
    L.push("");
    L.push("# Mutation strategy (how to make good changes)");
    L.push(strategy);                        // Feature A — the static policy, verbatim
  }
  // …# Current skill scores (filtered to `terms`) … # Change history … closing instruction
}
```

**Loaded once, threaded in** (`loop.js:236`): read `strategyFile` (CLI `--strategy <file>` or
`cfg.score.strategyFile`) **before** the round loop — it is static for the run, so there is no need to
re-read each round even though the briefing is re-rendered each round.

```js
const strategy = strategyFile ? fs.readFileSync(strategyFile, "utf-8") : "";
// in the loop:
fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), incumbent, { objective, terms, strategy }));
```

Empty / absent `strategyFile` → no section emitted → today's briefing exactly (§7).

---

## 3. Feature B — selectable scoring profiles (method-derived objectives) <a id="3-profiles"></a>

A **scoring profile** is the single source of truth for one optimization target. It owns three things that
today live in two places and can drift apart:

1. **the scalar reduction** — how raw `{eval, cost, steps}` means collapse to one number;
2. **the objective prose** — the `# Objective` text the agent reads;
3. **the displayed terms** — which score lines appear in `# Current skill scores` and in each attempt's
   delta line.

> **Key observation — the math is already general.** `score.js`'s linear `composite()` expresses every
> built-in profile below by zeroing weights. pure-eval is `{wCost:0, wSteps:0}`; eval+steps is
> `{wCost:0, wSteps:w}`; eval+cost is `{wCost:w, wSteps:0}`. So **the scalar code does not change** for the
> linear profiles. What is new is (a) a *named selector* mapping to a weight preset, (b) `renderForAgent`
> *deriving* the objective + which score/delta lines to show from the profile instead of hardcoding them,
> and (c) an optional `score(raw, ref)` hook so non-linear profiles (lexicographic, threshold-gated) can be
> added later without touching `composite()`.

**Built-in profiles:**

| id | reduction | objective (priority shown to agent) | displayed terms |
|---|---|---|---|
| `pure-eval` | `eval` | "Maximize the eval score. Cost and step count do **not** count — ignore them." | eval |
| `eval-cost` | `eval − wCost·cost/seed` | "Maximize eval first; among eval-neutral changes prefer the **cheaper** one. Step count is ignored." | eval, cost |
| `eval-steps` | `eval − wSteps·steps/seed` | "Maximize eval first; among eval-neutral changes prefer **fewer steps**. Cost is ignored." | eval, steps |
| `composite` *(default)* | `eval − wCost·cost/seed − wSteps·steps/seed` | "Maximize eval first (most important), then lower **cost**, then fewer **steps**." | eval, cost, steps |

**Where it plugs in:**

- **New `scripts/profiles.js`** — the registry: `PROFILES[id] = { id, label, weights?, score?, objective,
  terms }`. The four linear built-ins carry `weights` presets; the `composite` profile takes `wCost`/`wSteps`
  from `cfg.score` (so today's tunable weights still apply). A profile may instead carry a `score(raw, ref)`
  function for non-linear targets — `composite()` is then bypassed for that profile.
- **`score.js`** — `scoreEvaluation(db, cfg, evalId, ref, profile)`: if `profile.score`, call it; else call
  the existing `composite(raw, ref, profile.weights)`. Same raw means (`rawScores`) feed both. The returned
  record keeps `{eval, cost, steps, composite}` so the DB `attempts` schema (v2 §5) is unchanged — `composite`
  is just "the active profile's scalar."
- **`loop.js`** — resolve the profile once from `--score-method <id>` / `cfg.score.method`; pass
  `profile.objective` and `profile.terms` into `renderForAgent`; use the profile for the KEEP/REJECT test
  (`accepted = deltas.composite > minImprovement`, `loop.js:273`, unchanged — `composite` is now the
  profile's scalar). The hardcoded objective paragraph (`loop.js:69-74`) and the fixed eval/cost/steps lines
  (`loop.js:78-81`, `:92-95`) are replaced by profile-driven rendering.

**`renderForAgent` filters score/delta lines to `profile.terms`** — under `pure-eval` the briefing shows
only the eval line and only the eval delta, so the agent is never shown (and never told to chase) a metric
that is not in the score.

**Fold the method into the run identity.** `deriveRunId` (`loop.js:56-62`) already hashes `weights`; add the
profile `id` to that hash. Runs under different scoring methods are not comparable (different units, different
seed normalization), so a method switch must start a **fresh run row**, never resume an incompatible one. (A
profile that happens to zero a weight must not collide with a hand-zeroed `composite` run — hashing the id
prevents that.)

---

## 4. Feature C — the no-skill baseline (control reference line) <a id="4-baseline"></a>

Evaluate the suite **with no skill copied in** — the v2 `control` condition (§4 of v2: "a cell is 'skill' or
'control' purely by whether `./skill/` is copied in") — to get a genome-independent **baseline eval**: what
the bare agent scores on these tasks with no skill at all. The dashboard's optimization curve then carries it
as a flat **2nd line**, and the visible gap between the per-round skill-eval and that line *is the skill's
contribution*.

**It is report-only — `eval` is unchanged.** The optimized quantity stays the **raw skill score**; v3 does
**not** switch to `skill − control`. This is deliberate and consistent with the held-out decision in
[[mutation-loop-design]] ("control is ignored — eval is the raw skill score, not skill−control"). The
baseline is a *reference signal* you read, exactly like the held-out gap: its value is letting you *see* how
much the skill adds (and whether the suite discriminates at all), not changing what the hill-climb chases.
Gating or scoring on `skill − control` is the [rejected alternative](#11-rejected).

**Evaluated once, not per round — because control is genome-independent.** With no skill copied, the result
does not depend on the candidate, so the baseline is a single number for the whole run. Compute it at **round
0 by evaluating the seed with `conditions: ['skill','control']`** instead of `['skill']`:

- `evaluate()` already takes `conditions` (v2 §4); `ensureEvaluated` currently hardcodes `['skill']`
  (`loop.js:155`, `:179`). When baseline is on, the round-0 seed evaluation requests both conditions.
- The control cells live **inside the seed evaluation** — the `cells` PK is `(eval_id, condition, task,
  replicate)` (v2 §5), so skill and control cells coexist under one `evalId`. `score.js`'s `rawScores`
  already filters `r.condition === 'skill'` (`score.js:24`), so **the skill score is completely unaffected**;
  a new reader `baselineScore(db, cfg, evalId)` filters `condition === 'control'` and returns the control
  mean eval.
- **Cost:** `+ (tasks × replicates)` cells, **once** for the whole run (30 cells for `clean-train`'s 6×5),
  not per round. Off the hot loop entirely.

**Stored on the run, surfaced to the curve.** Add a nullable `runs.baseline_eval REAL` column (the only
schema touch in v3); set it at round 0 right after the seed eval, alongside `ref_cost`/`ref_steps`
(`loop.js:212` `updateRunRef`). The optimization-curve API (`/api/run/:id`, v2 §6) returns it; the SPA draws
a horizontal line at `baseline_eval` beneath the per-round eval trajectory. The console report prints it too:

```
no-skill baseline (control): eval 0.612
  seed skill adds      +0.316   (eval 0.928)
  champion skill adds  +0.341   (eval 0.953)
```

**Opt-in, off by default** — honoring v2's "control is not a default" stance. A `--baseline` flag /
`cfg.baseline: true`. Off → no control cells, no extra spend, no curve change (§7). This is the concrete
resolution of v2 open-decision §14.2: ship control as a **baseline reference line** (not the deferred
skill−control diagnostic panel, which can still come later).

---

## 5. How the features interact <a id="5-interact"></a>

All three are independent inputs — to `renderForAgent` (A, B), to the score (B), and to the dashboard/report
(C) — so they compose. Final briefing order is unchanged by C (the baseline is dashboard/report-side, not in
the agent's briefing — see open decision §11.4):

```
# Objective                      ← Feature B (profile.objective)
# Mutation strategy …            ← Feature A (static policy, if any)
# Current skill scores …         ← filtered to profile.terms (Feature B)
# Change history …               ← per-attempt deltas filtered to profile.terms (Feature B)
<closing one-change instruction>
```

Two couplings worth respecting:

- **A ↔ B.** A distilled strategy is implicitly tied to the profile it was distilled under — heuristics that
  help `pure-eval` (spend freely for any eval gain) differ from cost-sensitive ones (delete before adding).
  Pair them: name strategy files by profile (`strategy.pure-eval.md`) or keep a profile→strategy map in
  config. Mixing a cost-sensitive strategy into a `pure-eval` run is not a bug, but it feeds the agent advice
  the score won't reward.
- **B ↔ C.** The baseline is an **eval-space** quantity, and every profile shows the `eval` line, so the 2nd
  curve line pairs with the eval trajectory under *any* method. Draw the baseline only on the eval axis —
  never on the composite axis (its units shift per profile, §10).

C also pairs naturally with the **held-out** report: both are report-only reference signals (one says "how
much does the skill add over nothing," the other "does the gain transfer"), neither gates the hill-climb.

---

## 6. Config & CLI surface <a id="6-surface"></a>

`config.json` `score` block gains `method` and an optional `strategyFile`; a top-level `baseline` toggles C:

```json
"baseline": false,
"score": {
  "method": "composite",
  "wCost": 0.1,
  "wSteps": 0.02,
  "minImprovement": 0.0,
  "strategyFile": null
}
```

CLI overrides on `loop.js`: `--score-method <id>`, `--strategy <file>`, `--baseline` (parallel to the
existing `--model` / `--replicates` overrides). `cfg.score.method` defaults to `"composite"`; the `composite`
profile reads `wCost`/`wSteps` from the same block, so existing weight tuning is untouched. `minImprovement`
stays in the active profile's scalar units (see §10).

---

## 7. Backward compatibility <a id="7-compat"></a>

- **Defaults reproduce v2 exactly.** `method=composite` + config weights → same objective prose, same
  eval/cost/steps lines, same composite math, same KEEP/REJECT, same numbers in the v2 parity check (seed
  eval 0.928, same champion). `baseline=false` → no control cells, no `baseline_eval`, no curve line, no
  extra spend.
- **No `strategyFile` → no strategy section.** With all three features unset the briefing is byte-identical
  to v2.
- **`renderForAgent` signature changes**, but it is internal to `loop.js` — no external caller. The genome
  hashing and `attempts`/`cells` semantics are untouched; the only schema change is the **nullable**
  `runs.baseline_eval`, which old rows simply leave `NULL`.

---

## 8. Implementation sequencing <a id="8-seq"></a>

Each step verifiable on the fakes (zero spend).

```
1  profiles.js        registry of the 4 built-ins; `composite` reads cfg.score.{wCost,wSteps}. Pure data + the
                      objective strings + a `terms` list per profile; optional `score(raw,ref)` hook unused yet.
2  score.js           scoreEvaluation takes a profile; dispatch profile.score ?? composite(raw,ref,weights).
                      Add baselineScore(db,cfg,evalId) filtering condition==='control'. Raw means unchanged.
3  loop.js resolve     --score-method / cfg.score.method -> profile; fold profile.id into deriveRunId.
4  renderForAgent      take {objective, terms, strategy}; emit profile.objective; filter score + delta lines to
                      `terms`; insert the strategy section after Objective. KEEP/REJECT reads the profile scalar.
5  strategy load       --strategy / cfg.score.strategyFile; read once; thread into renderForAgent.
6  baseline (C)        --baseline / cfg.baseline -> round-0 seed eval uses conditions ['skill','control'];
                      runs.baseline_eval column + set after seed; baselineScore -> report line.
7  dashboard           /api/run/:id returns baseline_eval; SPA draws the flat 2nd line on the eval curve.
8  config + docs       config.json baseline + score.method/strategyFile; note new flags in loop.js usage + run.mjs.
```

Spine 1→2→3→4 is the value function; 5 (strategy) and 6–7 (baseline) are independent and can land in any order.

---

## 9. Verification plan <a id="9-verify"></a>

On the fakes (deterministic, zero spend):

- **Default parity.** `method=composite`, no strategy, `baseline=false` → reproduces v2 exactly (objective
  prose, displayed terms, numbers, champion hash, KEEP/cost-KEEP/REJECT sequence; no control cells).
- **pure-eval.** Briefing `# Objective` says eval-only; `# Current skill scores` shows **only** eval; each
  attempt's delta line shows **only** eval. A change that raises cost/steps but leaves eval flat is **KEPT**.
  `composite` column == raw eval.
- **eval-cost / eval-steps.** Objective names exactly the two active terms; the dropped term appears in
  neither the score lines nor the deltas; a regression on the dropped term does not trigger REJECT.
- **Strategy injection.** With a `strategyFile`, its contents appear verbatim under `# Mutation strategy`,
  positioned after `# Objective`; empty/unset → section absent.
- **Baseline.** With `--baseline`: the seed evaluation carries `condition='control'` cells; `baseline_eval`
  equals their mean eval; the **skill** eval/composite/champion are **identical** to the same run without
  `--baseline` (control is ignored in scoring); the curve API returns `baseline_eval` and the SPA renders a
  flat line under the eval trajectory; the console prints the baseline + per-skill "adds +Δ" lines.
- **Run identity.** Switching `--score-method` produces a **different run id** (does not resume the prior
  run); same method + config resumes as before. (`--baseline` does not change the run id — it only adds
  control cells to the seed eval and a report line.)

---

## 10. Risks & mitigations <a id="10-risks"></a>

- **Prose/score drift re-emerging.** The whole point of B is one source of truth — if anyone later hardcodes
  objective text again, the bug returns. → keep the objective string **on the profile**, asserted in a test
  that the rendered objective equals `profile.objective` for each built-in.
- **`minImprovement` means different strictness per method.** It is in the active scalar's units: under
  `pure-eval` it gates raw eval points; under `composite` an eval−weighted quantity. → document it; consider
  a per-profile default (open decision §11.2).
- **Cross-method comparison on the dashboard is apples-to-oranges.** Different units + seed normalization. →
  label each run row with its `method` (already in the run identity); never plot two methods on one composite
  axis, and draw the baseline (C) only on the eval axis.
- **Baseline cost / staleness.** Control adds `tasks × replicates` cells. → once per run, opt-in, off the hot
  loop. It is keyed to the seed evaluation's model/replicates like every other cell, so a model/replicate
  change re-derives it (no stale carry-over); `baseline_eval` is per-run, not global.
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
  objective prose, the displayed-terms list, and any non-linear reduction with nowhere to live. The registry
  is precisely that home.
- **A `--strategy` flag plumbed through `mutate.js` + `claude-mutator.mjs`.** Cleaner separation on paper,
  but three files change and the agent bin grows a second input. Folding the policy into the briefing the
  loop already writes (§2) is strictly less code for the same result.
- **Score on `skill − control` (make the baseline the zero-point).** Tempting — it directly rewards skill
  *contribution*. Rejected for the reason [[mutation-loop-design]] already settled: control roughly doubles
  every evaluation's cost (a control cell per skill cell, *every round*, not once), and a noisy per-round
  control estimate adds variance to the very signal the greedy keep/reject depends on. The raw skill score is
  the cheaper, lower-variance target; the baseline stays a once-per-run reference line.

**Open decisions**

1. **Non-linear profiles** — strict lexicographic ("eval first, break exact ties by steps") or threshold-gated
   ("count steps only once eval > 0.9"). The `score(raw, ref)` hook admits them; ship the four linear profiles
   first and add these only if a real run wants them.
2. **Per-profile `minImprovement`** — give each profile its own KEEP bar (in its own units) vs. one global
   knob. (Lean: per-profile default, global override.)
3. **Auto-distilled, profile-tagged strategies** — generate the §2 policy by mining the `attempts` table per
   profile, so `strategy.<method>.md` is produced, not hand-written. Out of scope for v3; the consumer side
   (the strategy channel) is built here so the producer can land later.
4. **Baseline in the agent briefing** — show the skill−control gap to the *mutator agent* (so it knows its
   headroom over nothing) vs. keep it dashboard/report-only. (Lean: report-only for now — putting the gap in
   front of the agent invites it to optimize the gap, which §4 explicitly is not the target.)
5. **Baseline confidence** — a single control mean hides per-task variance. If a run wants error bars on "how
   much the skill adds," raise control replicates independently of skill replicates. (Lean: reuse the skill
   replicate count; revisit only if the gap is read as significant near zero.)
```
