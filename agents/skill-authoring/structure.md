# Structure: SKILL.md style, support files, and when to split

## SKILL.md style

- Start at the method: `# <name>`, then the procedure. No opening prose — the task prompt
  already tells the solver what the task is.
- ONE canonical numbered procedure — imperative steps, decision points as explicit if/then
  rules. A menu of alternatives invites the wrong pick; give one good path the weakest model
  can follow.
- A pitfalls list earns its keep only when each item is a real failure mode with its fix.
  Delete generic advice ("read carefully", "think step by step") — it costs tokens on every
  task and changes nothing.
- Frontmatter carries only `name:` and `description:`; the body is everything the solver sees.

## References, examples, templates

Examples and templates anchor hard: the solver copies their shape even where it does not fit.
Use the minimum that pins down what prose alone cannot.

- **Worked example** — one complete input→correct-output pair, for when the output format is
  strict. Inline it if it is short and every task needs it, otherwise in a support file —
  never both copies of the same example.
- **Reference file** — material only some tasks need. Gate it with a trigger: "If <condition>,
  read `./skill/<file>`." If every task needs it, inline it instead.
- **Template** — a copy-then-fill skeleton for exact output formats, with the hard format rules
  right next to it.

## One file or many — when to split content out of SKILL.md

SKILL.md is the always-paid core: every task pays for every line. A support file costs one step
plus its tokens, only on the tasks that read it. Split by need and size, not tidiness:

- **Stays inline**: the core procedure and anything essentially every task needs.
- **Moves out**: material only some tasks need — especially mutually exclusive subtypes: a task
  of type A should never pay for type B's instructions.
- **Pointers say what the file contains AND when to read it.** A vague pointer produces a
  wasted read on every task, or a file that is never opened.
- **Keep pointers one hop from SKILL.md** — deep chains get skipped.
- **Name files by content**, and open a long file with a short list of what is inside.
- **Let the evidence arbitrate.** The rollout evidence in ../evidence/ shows whether a file is read. Read
  on every task → inline it. Never read when it would have prevented a failure → sharpen the
  trigger or inline the crucial line. Never read and never missed → delete it.
