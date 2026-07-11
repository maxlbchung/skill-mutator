# When to ship a script

Ship an executable (e.g. `./skill/solve.py`) when part of the task is **deterministic**: parsing,
enumeration/search, constraint propagation, arithmetic, validation, format conversion. One step
replaces a pile of 5×-priced generated code or reasoning tokens, and a script never makes
arithmetic slips.

- Python stdlib only — no network, no installs. Deterministic, seconds-fast; input via argv/stdin,
  output printed plainly.
- **I/O-agnostic, like the rest of the skill**: a script takes its file paths from argv (no
  defaults naming the eval's files), and any structured input format it parses must be one the
  skill itself defines — the solver produces it from the task materials. A script that reads the
  harness's own file names or parses the harness's own file formats is not part of a general
  skill; it is an adapter for one benchmark.
- In SKILL.md give the exact invocation, one input→output example, and the fallback procedure for
  when the script can't decide.
- A **checker/validator** is often the highest-value script: the solver answers, the script
  verifies, the solver revises only on failure — silent wrong answers become caught ones for one
  extra step.
- Don't script judgment calls (open-ended prose, subjective transformation): a confidently wrong
  script scores worse than guided reasoning.
