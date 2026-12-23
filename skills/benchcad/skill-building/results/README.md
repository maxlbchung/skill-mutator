# BenchCAD run, 2026-12-22 to 23

Haiku 5.5 builds the parts, Opus 5.6 writes the skill. 40 train / 40 val / 80 test parts, 1 run each,
part families disjoint across splits. Starter skill is `../../SKILL.md`; `round-N/` are the kept versions.
Stopped after round 4: two rounds in a row failed to raise the best validation score by 0.02.

| 80 unseen test parts | starter | round 1 | round 2 | round 3 | round 4 |
|---|---|---|---|---|---|
| matched (IoU >= 0.9) | 40.0% | 53.8% | 62.5% | 67.5% | 68.8% |
| mean IoU | 0.764 | 0.821 | 0.887 | 0.883 | 0.890 |
| cost per part | $0.0215 | $0.0144 | $0.0260 | $0.0247 | $0.0233 |
| steps per part | 16.2 | 12.0 | 16.8 | 17.7 | 16.8 |

Starter to round 4, bootstrap over parts, 95% interval: matched +28.8 points (+17.5 to +40.0; 25 parts
gained, 2 lost), IoU +0.126 (+0.085 to +0.172). Rounds 2, 3 and 4 are not distinguishable on test.
Validation score (mean of IoU and match), starter then rounds 1-4: 0.645, 0.718, 0.844, 0.850, 0.850.

- The gain comes from `fit.py`: it renders the candidate and tunes its dimensions against the target
  image. It adds up to 4 minutes of CPU per fit, which the cost figures do not include.
- An earlier run was discarded: a memory cap also hit the grader and turned correct parts into zeros.
- A container restart interrupted the test at 57 of 80 starter parts; it resumed with those kept.

![Charts](charts.png)
