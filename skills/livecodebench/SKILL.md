---
name: livecodebench
description: Solve competitive programming problems by designing a correct, efficient algorithm and implementing it as a clean Python 3 program.
---

# livecodebench

## Method

1. Before committing to an approach, estimate its operation count at the LARGEST constraints.
   Python handles roughly 10^7–10^8 simple operations within typical limits; if the estimate is
   above that, find a better algorithm — do not talk yourself into "should be acceptable".
2. Recursion that can go as deep as the input size will crash Python; rewrite it iteratively or
   raise the recursion limit.
3. Sample tests are tiny and rarely exercise the limits. After samples pass, also test extremes:
   a maximum-size input you generate yourself, minimum values, duplicates, degenerate
   structures. For tricky logic, cross-check against a brute-force reference on small random
   inputs.
4. Any failing check of your own means the solution is wrong. Never dismiss a failure as a
   special case, and never finish while a disagreement is unresolved.
