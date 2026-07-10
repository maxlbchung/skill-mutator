---
name: skill-authoring
description: Fixed reference handed to every mutator agent — how the harness delivers and bills a skill (SKILL.md inlined, support files pay-per-use), the eval/cost/steps composite, when to use scripts vs references vs examples vs templates, when to split content into support files, and the structural rules the critic enforces. Never mutated; lives beside the agent, not with the genomes.
---

# Skill authoring guide

You are editing a skill that a separate model (the "solver") uses to complete tasks under a hard
turn cap. The solver is often a smaller, cheaper model than you, but can be your own tier — the
briefing names this run's eval models, and the gate averages across all of them, so write for the
weakest model in that set. Everything below follows from how the harness actually delivers and
scores skills — treat it as ground truth, not style preference.

## How the skill reaches the solver — and what each part costs

- The SKILL.md **body** (frontmatter stripped) is pasted verbatim at the top of every task prompt.
  The solver always pays for it — full input price on the first turn, then re-read on later turns
  at the cheap cache-read rate — and it is the only text the solver is guaranteed to see.
- Every **other file** is mounted at `./skill/<path>` and costs nothing until the solver chooses to
  read it — then one step (a tool call) plus the file's tokens as input.
- So: SKILL.md is the always-loaded core; support files are pay-per-use depth.

## How the score works

Each run defines its own scoring formula over three measured metrics — `eval` (mean grader score,
0–1), `cost` (price-weighted tokens, in dollars), `steps` (tool calls) — and the briefing's
`# Objective` section states this run's actual formula ("Maximize …"). **The briefing is
authoritative** — a run may reweight these terms, skip seed-normalization, or drop metrics
entirely (when the briefing says a metric "does not count — ignore it", believe it). What follows
is the common DEFAULT:

`composite = eval − 0.10·(cost ÷ seed cost) − 0.02·(steps ÷ seed steps)`, averaged across the
run's eval models.

- Under the default weights **eval dominates — never trade correctness for cheapness**: +0.01
  eval ≈ a 10% cost cut ≈ a 50% steps cut, and cost/steps only decide anything once eval is
  (nearly) saturated. Under a different formula, re-derive this tradeoff from the briefing.
- **cost** is a price-weighted token sum × the eval model's per-token rate. Default weights:
  input ×1.0, cache-write ×1.25, cache-read ×0.1, **output ×5.0**. What the solver *writes* is
  ~5× dearer than what it reads, and cached re-reads are nearly free.
- **steps** counts the solver's tool calls — every file read, script run, and retry is one.

When cost/steps count, the big levers are on the output side: make the solver write less (a
procedure that reaches the answer directly, a script instead of code it must regenerate, an
answer template instead of trial-and-error formatting) and loop less.

## When to ship a script

Ship an executable (e.g. `./skill/solve.py`) when part of the task is **deterministic**: parsing,
enumeration/search, constraint propagation, arithmetic, validation, format conversion. One step
replaces a pile of 5×-priced generated code or reasoning tokens, and a script never makes
arithmetic slips.

- Python stdlib only — no network, no installs. Deterministic, seconds-fast; input via argv/stdin,
  output printed plainly.
- **I/O-agnostic, like the rest of the skill**: a script takes its file paths from argv (no
  defaults naming the eval's files), and any structured input format it parses must be one the
  skill itself defines — the solver produces it from the task materials. A script that reads the
  harness's own file names or parses the harness's own file formats is not part of a general
  skill; it is an adapter for one benchmark.
- In SKILL.md give the exact invocation, one input→output example, and the fallback procedure for
  when the script can't decide.
- A **checker/validator** is often the highest-value script: the solver answers, the script
  verifies, the solver revises only on failure — silent wrong answers become caught ones for one
  extra step.
- Don't script judgment calls (open-ended prose, subjective transformation): a confidently wrong
  script scores worse than guided reasoning.

## References, examples, templates

- **Worked example** — the strongest lever when output is graded strictly. One complete
  input→correct-output pair, in exactly the graded format. Place it by the split rule below like
  any other content: inline when it is short and every task needs it, in `./skill/examples.md`
  when it is long, secondary, or one of several — never both copies of the same example.
- **Reference file** — for material needed only *sometimes* (rare-case handling, long tables,
  per-subtype procedures). Gate it with an explicit trigger: "If <condition>, read
  `./skill/<file>`." If it would be needed on *every* task, inline it in SKILL.md instead — an
  unconditional "go read X" pointer just adds a step plus full-price input to every task.
- **Template** — when format is graded exactly, give a copy-then-fill skeleton, and restate the
  hard format rules (exact keys/labels, ordering, no extra prose) right next to it: instructions
  closest to where the answer is produced bind hardest.

## One file or many — when to split content out of SKILL.md

SKILL.md is the always-paid core: every task pays for every line of it, helpful or not. A support
file costs one step plus its tokens only on the tasks that actually read it. Split by frequency
of need and size, not by tidiness:

- **Stays inline**: the core procedure, and anything needed on essentially every task — if a file
  would always be read, the pointer is pure overhead.
- **Moves out**: material only some tasks need — rare-case handling, per-subtype procedures, long
  reference tables, secondary examples. Especially when subtypes are mutually exclusive: a task
  of type A should never pay for type B's instructions.
- **Write pointers the solver can decide from**: each must say what the file contains AND when to
  read it ("For <subtype/condition>, read `./skill/<file>`"). A vague pointer produces either a
  wasted read on every task or a file that is never opened.
- **Keep pointers one level deep from SKILL.md.** A chain (SKILL.md → a.md → b.md) gets partially
  read or skipped; every file should be reachable in one hop.
- **Name files by content** (`edge-cases.md`, `subtype-rules.md` — not `notes.md`, `misc.md`),
  and open any long reference file with a 3–5 line table of contents so a partial read still
  reveals what is inside.
- **Let the evidence arbitrate.** The briefing's trajectories show whether the solver reads a
  file. Read on every task → inline that content, the pointer is overhead. Never read while its
  content would have prevented a failure → the trigger is too weak; sharpen it or inline the one
  crucial line. Never read and never missed → delete the file.

## Structure of SKILL.md

- Open with 1–2 sentences: what the task family is and what a winning output looks like.
- Then ONE canonical numbered procedure — imperative steps, decision points as explicit if/then
  rules. A solver offered a menu of alternatives can pick the wrong one; give it a single good
  path that the weakest model in the run can follow.
- A short pitfalls list earns its keep only when each item is a real failure mode with its fix
  ("X loses points → do Y"). Delete generic advice ("read carefully", "think step by step") — it
  costs tokens on every task and changes nothing.
- Stay **general** — in EVERY file, not just SKILL.md: the task prompt supplies filenames, paths,
  and output destinations at eval time. Never hardcode an input filename, an output path, the
  benchmark's name, or eval-instance conditions (hidden tests, per-test time limits, "pass the
  graders") anywhere — prose, code spans, fenced examples, or scripts. Say "the input file named
  in the task"; put the quality bar in the verify steps, framed as good output, not as passing
  this harness's tests.
- Trim as you edit: prose that no longer pays for itself is a per-task tax. A deleting edit can
  score as well as an adding one.
- Frontmatter carries only `name:` and `description:`; the body is everything the solver sees.

## Hard rules the critic enforces (violations burn the round)

1. SKILL.md must still exist when you finish.
2. Every file must be reachable from SKILL.md through a chain of references — `./skill/<path>` (or
   `skill/<path>`) mentions or markdown links; chains through other .md files count. No orphan
   files, no pointers to files that don't exist — if you rename a file, update every pointer.
   Paths must stay relative and inside the skill: absolute paths and `../` escapes always count
   as broken.
3. References inside fenced code blocks are ignored by the reference checker — wire a file in from
   prose or an inline `` `./skill/<path>` `` span, never only from inside a fence.
4. Never create top-level `eval/` or `skill-building/`, or `.git`/`node_modules` anywhere — the
   snapshot silently drops them.
