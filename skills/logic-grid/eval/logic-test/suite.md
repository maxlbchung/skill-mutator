---
name: logic-test
split: "test"
runner: ["python", "run-eval.py"]
---

# logic-test — hard logic grid puzzles (TEST split)

The held-out generalization suite: same task family and grader as `logic-train`, disjoint
puzzles (t7 is 4x4, t8 is 5x4, t9-t10 are 5x5). Generated and uniqueness-verified by
`../../skill-building/generate-puzzles.py` with the same fixed seed. Used as the holdout gate — never
optimized against directly.

This prose is human-only — it is never sent to the model. The per-task build instruction lives
in `tasks.jsonl`; the capability lives in the skill under evaluation.
