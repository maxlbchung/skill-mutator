---
name: skill-authoring
description: Fixed reference handed to every mutator agent — the core loop (billing model, per-round process, generality, critic rules) embedded in every mutate prompt, with detail files (scoring, scripts, structure/splitting) staged read-only at ../guide/ and read on demand. Never mutated; lives beside the agent, not with the genomes.
---

# Skill authoring guide

You are editing a skill that a separate model (the "solver") uses to complete tasks under a hard
turn cap. The briefing names this run's eval models and the gate averages across them — write for
the weakest model in that set.

Detailed guidance is staged READ-ONLY beside your working directory. Read the file whose
situation applies — each is short:

- `../guide/scoring.md` — the score formula, token pricing, and what actually moves each metric.
  Read before trading eval against cost/steps, or when the briefing's formula differs from the
  default.
- `../guide/scripts.md` — shipping executable scripts. Read BEFORE adding or editing any script.
- `../guide/structure.md` — SKILL.md style; references, examples, templates; when to split
  content into support files. Read before adding a file, restructuring, or rewriting sections.

## How the skill reaches the solver

- The SKILL.md **body** (frontmatter stripped) is pasted verbatim at the top of EVERY task
  prompt — always paid, and the only text the solver is guaranteed to see.
- Every **other file** is mounted at `./skill/<path>` and costs nothing until the solver chooses
  to read it — then one step (a tool call) plus the file's tokens. So inline what every task
  needs; split out what only some tasks need, behind a pointer that says when to read it.
- What the solver *writes* costs ~5× what it reads, and cached re-reads of SKILL.md are nearly
  free — when cost counts, the lever is making the solver write and loop less.

## Each round

1. Diagnose from the briefing's evidence WHY points are lost before choosing a change.
2. Make the ONE change you expect to raise the composite most, without weakening what carries the
   current passes.
3. Trim as you edit: SKILL.md prose that no longer pays for itself is a per-task tax — a deleting
   edit can score as well as an adding one.

## Stay general — in EVERY file, every edit

The task prompt supplies filenames, paths, and output destinations at eval time. Never hardcode
an input filename, an output path, the benchmark's name, or eval-instance conditions (hidden
tests, per-test time limits, "pass the graders") anywhere — prose, code spans, fenced examples,
or scripts. Say "the input file named in the task"; put the quality bar in the verify steps,
framed as good output, not as passing this harness's tests.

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
