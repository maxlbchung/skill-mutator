---
name: skill-authoring
description: Fixed reference handed to every mutator agent — the core loop (billing model, per-round process, generality, critic rules) embedded in every mutate prompt, with detail files (scoring, scripts, structure/splitting) staged read-only at ../guide/ and read on demand. Never mutated; lives beside the agent, not with the genomes.
---

# Skill authoring guide

You are editing a skill that a separate model (the "solver") uses to complete tasks under a hard
turn cap. The briefing names this run's eval models — write for the weakest of them.

Detailed guidance is staged READ-ONLY beside your working directory. Read the file whose
situation applies — each is short:

- `../guide/scoring.md` — how the metrics are measured and what moves each one; the briefing
  states the formula. Read before trading eval against cost/steps.
- `../guide/scripts.md` — shipping executable scripts. Read BEFORE adding or editing any script.
- `../guide/structure.md` — SKILL.md style; references, examples, templates; when to split
  content into support files. Read before adding a file, restructuring, or rewriting sections.

## How the skill reaches the solver

- The SKILL.md **body** (frontmatter stripped) is pasted verbatim at the top of EVERY task
  prompt — always paid, and the only text the solver is guaranteed to see.
- Every **other file** is mounted at `./skill/<path>` and costs nothing until the solver chooses
  to read it — then one step (a tool call) plus the file's tokens. So inline what every task
  needs; split out what only some tasks need, behind a pointer that says when to read it.
- When cost counts, the first lever is making the solver write and loop less: output costs ~5×
  input. The body is the second: it is re-read on every step, so a 2,000-token body over a
  10-step task costs about as much as 900 tokens of output. `../guide/scoring.md` has the sum.

## Each round

1. Find WHERE points are being lost: the briefing's per-task lines, and
   `../evidence/current/INDEX.md` for every replicate. A cause seen in several tasks, or in every
   replicate of one, is worth more than a single unlucky run.
2. Find WHY before choosing: the rollouts show how the solver actually behaved, the task
   statements show what it faced, and the history is gathered knowledge — every attempt's diff
   plus its verdict and deltas records what has been tried and how it scored.
3. Make the change you expect to raise the composite most, without weakening what carries the
   current passes.

## Stay general — in EVERY file, every edit

The task prompt supplies filenames, paths, and output destinations at eval time. Never hardcode
an input filename, an output path, the benchmark's name, or eval-instance conditions (hidden
tests, per-test time limits, "pass the graders") anywhere — prose, code spans, fenced examples,
or scripts. Say "the input file named in the task"; put the quality bar in the verify steps,
framed as good output, not as passing this harness's tests. Nor copy a training task's rows,
questions or answers into the skill: write the rule they illustrate, with an example you made up.

## Hard rules the critic enforces (violations burn the round)

1. SKILL.md must still exist when you finish.
2. Every file must be reachable from SKILL.md through a chain of references — `./skill/<path>` (or
   `skill/<path>`) mentions or markdown links; chains through other .md files count. No orphan
   files, no pointers to files that don't exist — if you rename a file, update every pointer.
   Paths must stay relative and inside the skill: absolute paths and `../` escapes always count
   as broken.
3. References inside fenced code blocks are ignored by the reference checker — wire a file in from
   prose or an inline `` `./skill/<path>` `` span, never only from inside a fence. A file that a
   reachable script imports or opens by name counts as reachable.
4. Never create top-level `eval/` or `skill-building/`, or `.git`/`node_modules` anywhere — the
   snapshot silently drops them.
5. The directories beside yours (`../evidence/`, `../tasks/`, `../guide/` …) exist only for you. A
   skill file that mentions one is rejected: the solver has `./skill/` and nothing else.
6. SKILL.md needs a body. Its frontmatter is fixed: `name` and `description` are never shown to the
   solver, so edits to them are undone. The one exception is authoring a skill from an empty stub,
   where you write the description (1–1024 characters).
7. Scripts and `.json` files must parse; they are checked, not run. A skeleton that is meant to be
   filled in should have `template` in its name.
8. Size limits are only a sanity check, far above any useful size: 60,000 characters of body,
   256 KB per file, 1 MB in all.
