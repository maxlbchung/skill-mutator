# Objective
Make an effective, efficient skill for: Normalize messy CSV files into a clean, canonical form.

# Scoring and the KEEP/REJECT gate
The skill is scored by the eval model (claude-haiku-4-5-20251001). Maximize eval − 0.10·(cost / seed cost) − 0.02·(steps / seed steps). The skill is the ONLY artifact that ships: your job is to DISTILL a working solving method into it — concrete steps, decision rules, and checks — so the eval model (claude-haiku-4-5-20251001) can follow that method on unseen tasks of this kind. A change is KEPT unless the composite is DECISIVELY worse than the incumbent; ties are kept (a "within noise" note means a tie, not a proven win). Aim for clear improvements.

The per-task evidence and train deltas below come only from validation-selected skills; use them to see WHERE points are lost and what to fix. KEEP/REJECT is decided first on a SEPARATE held-out VALIDATION suite you never see per-task. Each change's note records how validation moved (Δcomposite, Δeval, Δcost, Δsteps) — how much, never which tasks. Prefer changes that encode transferable METHOD and KNOWLEDGE — the reasoning steps, rules, and checks a competent solve demonstrates — over ones that pattern-match the exact training cases. Memorized per-task answers, task-specific constants, and "if this exact input then that output" rules do not carry to validation; a general method does.

# Current skill scores (incumbent — round 0)
- eval:      0.9276
- cost:      0.0028
- steps:     3.0000
- composite: 0.8076

# Incumbent failure evidence (training suite, worst composite first)
Per-task scores for the incumbent (averaged across replicates). A task can lose composite by failing tests or by costing too much even at full marks:
- task t1: composite 0.7967, eval 0.9167, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8333
- task t4: composite 0.7967, eval 0.9167, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8333
- task t2: composite 0.8086, eval 0.9286, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8571
- task t5: composite 0.8086, eval 0.9286, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8571
- task t3: composite 0.8175, eval 0.9375, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8750
- task t6: composite 0.8175, eval 0.9375, cost 0.0028, steps 3.0000 — failing tests: row_precision 0.8750

# Recent rounds (last 1 of 1 — full log: ../history/ledger.md, per-round diffs: ../history/round-K.diff)

## round 0 — SEED
change: seed

# On demand (read-only, beside your working directory)
- ../evidence/current/<task>-rep<i>.md — every rollout of the current skill, all tasks and replicates.
- ../evidence/attempts/round-K/ — the rollouts of each trained past attempt.
- ../history/ledger.md — every attempt: verdict, summary, reasoning, deltas, note.
- ../history/round-K.diff — exactly what round K changed.
- ../tasks/<id>.md — the full training task statements.

Make ONE coherent, focused change to the skill that you expect to raise the composite score (a new file plus the reference that wires it in counts as one change). You have full file authority in your working directory: EDIT files, ADD new files, DELETE files, and create subdirectories — splitting into multiple files is welcome where it helps the eval model. SKILL.md is the entry point the eval model always sees; every other file must be reachable from SKILL.md through a chain of references (`./skill/<path>` mentions or markdown links; chains through other .md files count). An unreferenced (orphan) file, a pointer to a missing file, or a top-level file/dir named `eval`, `skill-building`, `.git`, or `node_modules` (reserved — silently stripped from the committed skill) fails a deterministic check and costs you a retry. Keep the skill GENERAL — a portable method for this kind of task, not an adapter for this eval harness: never reference the harness's file names (the tasks above name their input files and output paths — those come from the task prompt at eval time, not from the skill), its file formats, the benchmark's name, or grading conditions, in any skill file or bundled script.