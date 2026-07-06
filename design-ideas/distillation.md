# Skill distillation (Fable 5)

*Researched 2026-07-03.*

## What it is

"Skill distillation" is the emerging practice of using Claude Fable 5 — the most capable (and most
expensive, $10/$50 per Mtok) Claude model — to **author skills that cheaper models then execute**.
Instead of paying Fable-rates on every run, you pay once for Fable to study a project/task and write
down its working discipline as portable skill files (`.claude/skills/`, SKILL.md); Opus 4.8 / Sonnet /
Haiku then follow those instructions at a fraction of the cost, at close to Fable-level quality.

The pattern people converged on:

1. **Discovery** — prompt Fable as a "departing principal architect": study the code, git history,
   test failures, and pain points *before* writing anything. Repo kept read-only.
2. **Authoring** — Fable writes skills as markdown, with the rule that *every skill must be justified
   by a real, observable failure mode* (in the code, tests, or history) — not generic advice.
3. **Blind evaluation** — run the cheap model with vs. without the skill on tasks with planted
   errors; a separate grader judges pairs blind against a rubric it alone sees. One published
   experiment: 12 wins / 2 ties across 6 skills on Opus 4.8.
4. **Iteration** — diagnose failures from actual outputs, rewrite, retest on **held-out** tasks.

Known pitfalls: skills can't bridge genuine capability gaps between models, and a wrong or
overstated runbook is *worse than none* — hence the emphasis on failure-grounded authoring and
blind, held-out evaluation.

(Not to be confused with Fable 5's *distillation detection* — an unrelated anti-abuse classifier
that reroutes suspected model-extraction traffic to Opus 4.8.)

## Why this maps almost 1:1 onto skill-mutator

This project already **is** a skill-distillation harness — the community workflow above is our loop,
done by hand:

| Distillation practice | skill-mutator equivalent |
|---|---|
| Expensive author, cheap executor | `--mutator-model` vs `--model` (already separate knobs) |
| "Justified by a real failure mode" | the briefing's **failure evidence** (worst tasks/tests first) |
| Blind rubric grading | the deterministic/LLM graders in `scripts/eval/` |
| Retest on held-out tasks | `--holdout` transfer gap report |
| Iterate on actual outputs | the attempts history + diffs the mutator sees each round |

## How to implement it here: no new code

Distillation is already expressible as a configuration — Fable authors, a cheap model executes:

```sh
node run.mjs --real --mutator-model claude-fable-5 --model claude-haiku-4-5-20251001 ...
```

The economics work out exactly as the articles describe: eval cells (`#tasks × replicates` per
candidate, on the cheap build model) dominate spend, while the Fable premium is paid on just one
mutator call per round. Everything else the manual workflow prescribes — failure-grounded
authoring, blind grading, held-out verification, iteration on actual outputs — is already the
loop's mechanics. No new fields, flags, or strategies needed; at most a README settings-table note
recommending this split.

### Does the prompt need to change?

Not for distillation to *work* — the distilling force is the keep-gate, not the prompt. Whatever
the mutator writes survives only if it raises the cheap executor's measured score, and the failure
evidence feeds back where that executor loses points, so the skill converges toward
weak-model-followable instructions under any prompt wording.

One prompt-side tweak is worth it anyway: **tell the mutator who its reader is.** The single-model
objective (`renderForAgent`, `scripts/loop.js:140`) never says which model runs the skill (multi-model
runs name the models, but only to explain the averaging gate). Fable's natural register assumes a
reader with Fable-level judgment; the core craft in the distillation write-ups is writing for a
*weaker* reader — explicit, mechanical, no implied judgment. Without being told its audience, Fable
rediscovers this via rejected rounds. One config-derived line in the objective section fixes that;
no new fields.

Phrase it as a **capability descriptor, not just a model name**. A bare name invites the mutator's
pretraining priors about that model — which may be stereotyped (blanket over-simplification that
bloats the skill and eats the cost score), stale, or empty if the executor postdates the mutator's
cutoff. What the author needs is the calibration signal: "your reader is a smaller, cheaper model —
prefer explicit mechanical steps over guidance that assumes judgment," derived from the configured
tiers (and only when the executor really is a lower tier — an overstated framing is its own bias).
Include the name as context if you like, but the descriptor is the load-bearing part, and the
failure evidence stays the ground truth the prior must defer to. (The keep-gate contains any
residual bias either way — a prior-driven edit that doesn't help the measured executor is
rejected; it just wastes the round.)

Deliberately unchanged: the **one-focused-change contract** (it's what keeps each score delta
attributable to one change) and the **contamination boundary** (the articles' "study the whole
project" discovery pass is intentionally impossible here — failure evidence is the sanctioned
window into the executor's weaknesses). The contract also doesn't cap how big a single change is:
a wholesale rewrite remains a legitimate, if risky, single candidate.

## Sources

- [Claude Fable 5 and Claude Mythos 5 — Anthropic](https://www.anthropic.com/news/claude-fable-5-mythos-5)
- [How to Make Claude's Smartest Model Train Its Cheaper One](https://abhijayvuyyuru.substack.com/p/how-to-make-claudes-smartest-model)
- [Claude Fable 5 Skills: Keep the Rigor on Opus 4.8](https://www.iwoszapar.com/p/claude-fable-5-skills)
- [Agent Skills — Claude Platform Docs](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview)
- [Equipping agents for the real world with Agent Skills — Anthropic](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)
- [Gate News: Fable 5 distillation *detection* (the unrelated anti-abuse feature)](https://www.gate.com/news/detail/claude-fable-5-adds-a-distillation-detection-mechanism-with-a-trigger-rate-21750948)
