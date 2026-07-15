# When to ship a script

Ship an executable (e.g. `./skill/solve.py`) when part of the task is **deterministic** —
parsing, search, arithmetic, validation. One step replaces many 5×-priced output tokens, and a
script never slips on arithmetic.

- Python stdlib only — no network, no installs. Input via argv/stdin, output printed plainly.
- **I/O-agnostic, like the rest of the skill**: paths come from argv (no defaults naming the
  eval's files), and any structured format it parses must be one the skill itself defines. A
  script that reads the harness's file names or formats is an adapter for one benchmark, not
  part of a general skill.
- In SKILL.md give the invocation and what to do when the script cannot decide.
- A **checker** is often the highest-value script: the solver answers, the script verifies, the
  solver revises only on failure.
- Don't script judgment calls: a confidently wrong script scores worse than guided reasoning.
