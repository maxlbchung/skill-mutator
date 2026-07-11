# Structure: SKILL.md style, support files, and when to split

## SKILL.md style

- Open with 1–2 sentences: what the task family is and what a winning output looks like.
- Then ONE canonical numbered procedure — imperative steps, decision points as explicit if/then
  rules. A solver offered a menu of alternatives can pick the wrong one; give it a single good
  path that the weakest model in the run can follow.
- A short pitfalls list earns its keep only when each item is a real failure mode with its fix
  ("X loses points → do Y"). Delete generic advice ("read carefully", "think step by step") — it
  costs tokens on every task and changes nothing.
- Frontmatter carries only `name:` and `description:`; the body is everything the solver sees.

## References, examples, templates

- **Worked example** — the strongest lever when output is graded strictly. One complete
  input→correct-output pair, in exactly the graded format. Place it by the split rule below:
  inline when it is short and every task needs it, in `./skill/examples.md` when it is long,
  secondary, or one of several — never both copies of the same example.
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
