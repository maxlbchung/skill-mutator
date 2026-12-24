# TaxCalcBench run, 2026-12-24

Haiku 5.5 prepares the returns, Opus 5.6 writes the skill. TaxCalcBench TY25, 15 train / 15 val / 20 test
returns, 1 run each; the final test was run 3 times. Starter skill is `../../SKILL.md`. Final skill, chosen on validation: `round-2/`.

| | starter | round 1 | round 2 (final) | round 3 (rejected) | round 4 (rejected) |
|---|---|---|---|---|---|
| train, fully correct | 7% | 60% | 80% | 93% | 87% |
| val, fully correct | 7% | 20% | 27% | 27% | 27% |
| **test, fully correct** | 15% | 33.3% | 26.7% | - | - |
| test, lines correct | 67.3% | 77.2% | 76.8% | - | - |
| test, cost per return | $0.0251 | $0.0177 | $0.0184 | - | - |

Test numbers pool 3 runs of each return (fully correct per run: starter 3, 3, 3; round 1 7, 8, 5;
round 2 5, 4, 7, of 20). Bootstrap over returns, 95% interval, starter to round 2: fully correct
+11.7 points (-6.7 to +31.7), lines +9.5 points (+3.0 to +16.3). Starter to round 1: +18.3 (0 to +36.7)
and +9.9 (+2.4 to +17.9). Rounds 1 and 2 are not distinguishable (-6.7, -16.7 to +1.7).
Train rises far more than val or test: the rules added fit the training returns' situations.

- A usage limit interrupted round 2 at 13 of 15 validation returns. It was finished later and used as
  the seed of a second run, so rounds 3 and 4 are rounds 1 and 2 of that run. A round restarted from
  round 1 in between was dropped with 14 of 15 validation returns graded.
- The mutator looked up official 2025 state forms and instructions on the web.
- The benchmark is for evaluation only, not model training, and these scores are not comparable with
  its leaderboard: agents get a shell, and the skill was tuned on 30 of the 50 returns.

![Charts](charts.png)
