---
name: clean-test
split: "test"
runner: ["python", "run-eval.py"]
---

# clean-test — CSV normalization (TEST split / held-out)

The disjoint held-out suite the mutator's SELECTION never reads — only the promotion gate does. Same
contract and grader as clean-train, different datasets (tasks t7–t10). A genome that captured real
normalization capability on train holds its skill−control delta here; one that overfit the train
tasks collapses. This prose is human-only and never sent to the model.
