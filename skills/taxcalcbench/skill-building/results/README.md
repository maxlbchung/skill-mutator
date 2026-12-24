# TaxCalcBench run, 2026-12-24

Haiku 5.5 prepares the returns, Opus 5.6 writes the skill. TaxCalcBench TY25, 15 train / 15 val / 20 test
returns, 1 run each. Starter skill is `../../SKILL.md`. Final skill, chosen on validation: `round-2/`.

| | starter | round 1 | round 2 (final) | round 3 (rejected) | round 4 (rejected) |
|---|---|---|---|---|---|
| train, fully correct | 7% | 60% | 80% | 93% | 87% |
| val, fully correct | 7% | 20% | 27% | 27% | 27% |
| **test, fully correct** | 15% | 35% | 25% | - | - |
| test, lines correct | 67.5% | 77.6% | 78.1% | - | - |
| test, cost per return | $0.0254 | $0.0194 | $0.0189 | - | - |

Starter to round 2 on test, bootstrap over returns, 95% interval: fully correct +10 points (-20 to +35;
5 returns gained, 3 lost), lines +10.7 points (+2.7 to +18.2). Rounds 1 and 2 are not distinguishable.
Train rises far more than val or test: the rules added fit the training returns' situations.

- A usage limit interrupted round 2 at 13 of 15 validation returns. It was finished later and used as
  the seed of a second run, so rounds 3 and 4 are rounds 1 and 2 of that run. A round restarted from
  round 1 in between was dropped with 14 of 15 validation returns graded.
- The mutator looked up official 2025 state forms and instructions on the web.
- The benchmark is for evaluation only, not model training, and these scores are not comparable with
  its leaderboard: agents get a shell, and the skill was tuned on 30 of the 50 returns.

![Charts](charts.png)
