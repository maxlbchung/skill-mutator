# AutomationBench run, 2026-12-22

Haiku 5.5 runs the tasks, Opus 5.6 writes the skill. Starter skill is `../../SKILL.md`; `round-N.md` are the kept versions.
Trained on ab-train-large, gated on ab-val-large (2 replicates), tested once on ab-test-medium (60 unseen tasks, 2 replicates).

| Version | Train solved | Val solved | Test solved | Test checks met | Test cost/task | Test steps |
|---|---|---|---|---|---|---|
| Starter | 36% | 45% | 43.3% | 81.2% | $0.0147 | 13.8 |
| Round 1 | 60% | 50% | 50.0% | 85.6% | $0.0089 | 8.1 |
| Round 2 | 65% | 54% | 52.5% | 86.7% | $0.0093 | 8.7 |
| Round 3 | 74% | 56% | 51.7% | 86.0% | $0.0098 | 8.7 |

Round 3 vs starter on test, bootstrap over tasks, 95% interval: solved +8.3 points (-0.8 to +18.3), checks +4.7 (+0.1 to +9.9).
Train keeps rising while test is flat after round 1: later rounds mostly overfit.
