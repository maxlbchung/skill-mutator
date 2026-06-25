---
name: clean-train
split: "train"
runner: ["python", "run-eval.py"]
---

# clean-train — CSV normalization (TRAIN split)

The training suite the mutator optimizes over. Each task ships a messy `original.csv`
(leading/trailing whitespace, mixed case, duplicate rows, and fully-blank rows) and asks the
agent to write a normalized `output/cleaned.csv`. The grader (`run-eval.py`) scores row-multiset
precision/recall against the canonical full normalization (trim -> lower -> dropblank -> dedupe).

This prose is human-only — it is never sent to the model. The per-task build instruction lives in
`tasks.jsonl`; the capability (how to normalize) lives in the skill under evaluation.
