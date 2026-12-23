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

## xl run (1 replicate, more tasks)

80 train / 80 val / 120 test tasks, one run each, restarted from the starter skill. Stopped after
round 3: two rounds in a row had failed to raise the best validation score by 0.02. Best skill at that point: `xl-round-3.md`; see below for round 4.

| 120 unseen test tasks | starter | round 2 | round 3 |
|---|---|---|---|
| fully solved | 38.3% | 45.8% | 49.2% |
| checks passed | 79.6% | 83.5% | 85.8% |
| cost per task | $0.0146 | $0.0096 | $0.0096 |
| steps per task | 14.0 | 8.3 | 8.2 |

Starter to round 3, solved: +10.8 points (95% CI +2.5 to +20.0; 21 tasks gained, 8 lost).
A container restart interrupted round 1 (57 of 80 training tasks graded), so it was never judged, kept
or tested; round 2 started again from the starter. Validation scores, starter then rounds 1-3:
0.607, 0.640, 0.629, 0.629 (round 1's 80 validation tasks had finished).

### Rounds 4 to 6 (2026-12-23)

Continued from round 3. Winning skill: `xl-round-4.md`. Stopped after two more flat rounds.
Validation scores for rounds 4-6: 0.682 (kept), 0.637 (rejected), 0.671 (rejected).

| 120 unseen test tasks | starter | round 3 | round 4 |
|---|---|---|---|
| fully solved | 38.3% | 49.2% | 51.7% |
| checks passed | 79.6% | 85.8% | 87.1% |
| cost per task | $0.0146 | $0.0096 | $0.0106 |
| steps per task | 14.0 | 8.2 | 8.8 |

Starter to round 4, solved: +13.3 points (95% CI +5.0 to +21.7; 22 tasks gained, 6 lost).
Round 3 to round 4, solved: +2.5 points (95% CI -4.2 to +9.2), so not distinguishable.
The first round 4 test attempt hit an account usage limit before any task ran; it was rerun in full.
3 of round 6's 80 training tasks also failed, but its validation tasks all finished.

![Charts](charts.png)
