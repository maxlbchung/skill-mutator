---
name: clean-dev
split: "dev"
runner: ["python", "run-eval.py"]
---

# clean-dev — CSV normalization (DEV split / validation)

The validation suite — the ranking + KEEP/REJECT gate of the three-way split (train = the
mutator's evidence, validation = the gate, test = on-demand report). Same contract and grader as
clean-train, different datasets (tasks t11–t13). The mutator never sees per-task validation
results — only how much the validation composite moved — so gating here resists overfitting the
train tasks. This prose is human-only and never sent to the model.
