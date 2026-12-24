---
name: benchmark-to-suite
description: Convert an external benchmark into a skill folder with train/test eval suites for the mutation loop. Use when asked to add a new benchmark, task family, or eval suite to this repo.
---

# benchmark-to-suite

Turn an external benchmark (HuggingFace dataset, published eval, generated task family) into
`skills/<name>/` with a seed skill and SIX eval suites the mutation loop can run:
three disjoint splits — train (optimize on), val (holdout during evolution), test (touch only
for final reporting) — at a **1:1:3 task-count ratio** (val matches train in size: it gates
KEEP/REJECT every round, so a starved val decides runs on noise), each in two sizes — **lite** (fewer
tasks, cheap iteration) and **full** (final numbers), with lite a nested subset of full so
lite scores predict full. Naming: `<name>-<split>-<size>`, e.g. `lcb-train-small`. The harness
accepts `split: train|test|val` in suite.md.
The reference implementation of the pipeline is `skills/livecodebench/` — read its
`skill-building/build-suites.py` when in doubt.

All reusable machinery lives in `scripts/` next to this file. The ONLY bespoke code per
benchmark is a thin adapter (`skills/<name>/skill-building/build-suites.py`) that parses the
raw data and calls the library. Do not re-implement fixture writing, graders, smoke tests, or
validation.

## Requirements a benchmark must meet (reject it otherwise)

- **Deterministic verification** — a program can score the deliverable exactly (execute tests,
  compare output). No LLM judges, no multiple choice (invites memorization, not procedure).
- **Fair** — solvable from the task inputs by reasoning alone; no external knowledge lookups
  the agent can't do, no hidden conventions.
- **Headroom with gradient** — the subject model (see `config.json` `model`) should land
  mid-range at baseline, not ~0% or ~100%; the grader must emit continuous partial credit,
  not just pass/fail, or the loop has no gradient. The subject model is chosen per run
  (haiku, sonnet, opus, or fable) — match the benchmark to a worker tier rather than
  rejecting it outright: a bench that saturates for opus may be perfect for haiku, and a
  frontier-difficulty bench that floors haiku may sit mid-band for opus/fable. Record the
  intended tier in the suite.md prose.
- **Uniform subset** — filter to instances one grader can score identically (e.g. LCB was
  filtered to stdin/stdout problems, dropping functional-call ones). Drop statements that
  accept any of several answers or a numeric tolerance when the grader compares exactly.
- **Hidden tests that decide** — at least 5 per task that the agent cannot read off its
  inputs (3 where the benchmark has few; set `min_hidden_tests` in suite.md). A visible
  sample is not a test: with samples in the hidden set, a program that prints the samples'
  answers earned `solved` on 12 of 100 LCB tasks.

## The grader's contract: whose fault was it?

A score of 0 says "the skill's output was bad". A grader must never say that about its own
breakage, and must never stay silent about bad output:

- **Bad deliverable** (missing, empty, a directory, not UTF-8, unparsable, crashing, too slow):
  exit 0 and write a result under the SAME test names as always, score 0. Read text with
  `utf-8-sig`, so a byte-order mark costs nothing.
- **Broken setup** (answer key or fixture missing or corrupt, interpreter or package missing,
  the reference solution itself failing): print the reason to stderr and **exit 3 without a
  result file**. The runner retries such a cell and never scores it.

Also: do not run delivered code in the suite dir (it could read the key) — give it a temp
directory; send its output to files with a size cap; feed the tests and a per-run random key
to an in-process harness over stdin, so printing a fake result line counts for nothing; fix
the hash seed and re-seed random generators. Rescale a score whose floor is high (handing the
input back untouched scored 0.5 on canitedit) so that no work earns 0.

## Suite manifest — the recorded selection

`skills/<name>/skill-building/suite-manifest.json` (committed) is the OUTCOME of the
curation: which source instances landed in which suite, in task order, with content
hashes and any measured deal covariates (e.g. cie's before_pass_rate — measured under a
time limit, so re-measuring is NOT guaranteed to reproduce; the manifest freezes the
value actually used). eval/ trees are gitignored, so this file is what makes the suites
reconstructable from a clone: `build-suites.py` **reproduces the manifest by default** —
no re-filtering, no gold re-check, no re-split — and hard-fails if a recorded id is
missing or a task's content hash drifted (upstream data changed; a silent rebuild would
not be our suites). Re-dealing (ratio change, new blocklist entries) is the explicit act
`build-suites.py --redeal`, which recomputes the selection and rewrites the manifest.
Reference implementation: `skills/canitedit/skill-building/build-suites.py`
(compute_plan / plan_from_manifest / task_sha per task).

## Task-quality registry

`skills/<name>/skill-building/task-blocklist.json` (committed, human-editable) records
faulty benchmark instances by STABLE source id — the same id the splitters hash, never
per-suite t-numbers. Every adapter passes its pool through `suitegen.apply_blocklist`
before splitting, so a recorded instance is never dealt into any suite again. Entries
carry their reason and provenance (`source`: `gold-check` | `llm-audit` | `manual`);
delete an entry to re-admit the instance on the next build. Three feeders:

- **Gold check** (build-time, mechanical): where the benchmark ships reference solutions,
  the adapter grades them against the hidden tests — gold must score solved=1.0 (and,
  where meaningful, the unedited input must NOT) — and records failures via
  `suitegen.record_faulty`. See `skills/canitedit`'s `verify_pool`. Run it with as many
  graders in parallel as a real run (`config.json` `concurrency`), and drop golds that are
  slow, depend on the clock, or change with the state of the global random generator
  (`skills/dscodebench`). Save each gold with `suitegen.write_gold` for `validate.mjs`.
- **LLM spec audit** (one-time, per pool):
  `node .claude/skills/benchmark-to-suite/scripts/audit-tasks.mjs <suite-dir>...`
  shows a judge model each task's instruction+inputs beside its hidden grader files and
  flags contradictions, unstated requirements, and ambiguous specs (conservative: fair
  difficulty is not faultiness). Audit the largest built tier of all three splits (that
  covers the pool), review the flags, then rebuild so exclusions take effect. Large files
  are shortened for the judge; such verdicts are marked `[judged on a part: ...]`.
- **Manual**: autopsied defects go in by hand with `source: "manual"`.

A new blocklist entry takes effect at the next `--redeal` (default builds keep
reproducing the committed manifest, which records the selection the entry predates).

## Workflow

1. **Scaffold** the skeleton (safe to re-run; never overwrites existing files) — creates all
   six suite dirs with suite.md templates and grader copies:
   `python .claude/skills/benchmark-to-suite/scripts/suitegen.py scaffold skills/<name> [--prefix <short>] --grader run-program`
   Graders: `run-program` (program vs hidden stdin/stdout tests) or `match-json` (JSON
   deliverable vs answer key, leaf-level partial credit). A custom grader must follow the
   contract above; either template shows it.
2. **Download** raw data to `skills/<name>/skill-building/data/` (already gitignored). Record
   the exact URL + version in the adapter header. If a field needs unpickling (untrusted!),
   use `suitegen.decode_b64_zlib_pickle_json` / `safe_unpickle_primitives` — never raw
   `pickle.loads`, the permission sandbox will (rightly) block it.
3. **Write the adapter** by filling the scaffolded `build-suites.py` TODOs, using from
   `suitegen`: `SuiteWriter` (fixtures + tasks.jsonl), `split_hashed` (1:1:3 disjoint
   splits assigned by a deterministic hash shuffle of stable ids), `pick_evenly`
   (deterministic selection), `cap_tests` (bound grading time, keeping tests of all sizes;
   log kept/total and drop the task when too few survive). Record `hidden_tests` in each
   task's meta.json. Rules:
   - Deterministic end to end: no RNG, no timestamps; give every instance a stable id
     (dataset id, source path — never a list position) and split with `split_hashed`. The
     sha256 order is a reproducible shuffle, so splits are difficulty-balanced draws of
     the same distribution instead of contiguous windows of whatever order the dataset
     ships in. Reserve `split_chrono` (over a date-sorted pool) for still-live benchmarks
     where the test split must isolate the newest / post-cutoff instances for
     contamination resistance. At small tier sizes one hash order is still a single draw —
     train and val can land at visibly different difficulty. `split_hashed_trainval` keeps
     `split_hashed`'s test window identical and re-deals only the train+val remainder
     round-robin over an independent salted hash; pass `key=` a difficulty covariate from
     the raw data (a difficulty label, a build-time measured floor) so train and val carry
     matched profiles of it, and tier picks come out covariate-stratified.
   - Sizes per suite honor the ratio at both scales: lite ≈ 30 tasks total (6/6/18); the
     full build targets a size tier — **small ≈ 50 (10/10/30), medium ≈ 100 (20/20/60),
     large ≈ 200 (40/40/120)**. Pick the largest tier the pool supports; a ~50-instance
     pool covers small and a ~100 pool covers medium, so modest benchmarks still ship full.
     A pool smaller than even the small total → scale counts down proportionally, keeping
     the ratio; never exhaust one split to hit a quota. Mind cost: each task costs
     replicates × rounds agent sessions, so full suites are for one-shot measurement, not loop
     iteration. Build lite by `pick_evenly` over the FULL suite's chosen instances (nested
     subset), never an independent draw.
   - Difficulty quotas within each split, mid-heavy (headroom lives in medium problems);
     apply them when picking the full suite.
   - `model_files` = everything the agent sees (statement, samples); `grader_files` = answer
     key (`tests.json`/`expected.json`) — never listed as inputs.
   - The prompt row states the deliverable path/format, mentions provided sample files, and
     discloses grading conditions the agent must plan for (time limits, hidden edge cases).
     Capability guidance belongs in the seed skill, not the prompt.
4. **Write prose**: fill the suite.md TODOs (provenance, selection rule, what the grader
   scores — human-only text) and seed the skill. Seed rules: general capability only — no
   benchmark names, no task I/O specifics (those live in the prompt row), nothing the
   model would do anyway; keep it minimal and let the loop evolve it. A skill is a
   directory, not a list of steps: SKILL.md can stay tiny and lean on sibling files
   (scripts, references, examples) when a file carries the leverage better than prose —
   everything in the skill dir except eval/ and skill-building/ ships in the genome.
5. **Wire** `config.json`: add all six suites under `"suites"` as
   `"<prefix>-<split>-<size>": "skills/<name>/eval/<prefix>-<split>-<size>"`.
6. **Verify** (all four must pass before declaring done):
   - `node .claude/skills/benchmark-to-suite/scripts/validate.mjs skills/<name>/eval/*` (all six
     at once; add `--all` before shipping). Besides the files it checks split overlap, hidden
     test counts, manifest and blocklist, and runs the grader: bad deliverables, the same one
     twice, a broken answer key (exit 3), and the gold where there is one. Read its warnings:
     a val split under 20 tasks cannot settle a KEEP/REJECT.
   - `python .claude/skills/benchmark-to-suite/scripts/smoke.py <suite-dir> t1 <known-correct-solution>` → solved 1.0.
     Hand-solve the easiest task to produce this solution; also run a known-wrong one (expect
     partial credit) and `--empty` (expect 0, not a crash).
   - Spot-read 2-3 fixtures: statement complete, samples present, answer key plausible.
   - Run the LLM spec audit over the largest tier of all three splits (see Task-quality
     registry above), review flags, and rebuild if any landed — a suite shipped with a
     contradictory or unstated-requirement task headlines the mutator's failure evidence
     with an unwinnable target.

## Launch

Iterate with the lite suites, report with the full ones. Train (`--suite`) is the mutator's
evidence; val (`--val`, required + distinct) ranks candidates and gates KEEP/REJECT each round;
the test suites stay untouched until a final, one-shot measurement — repeated peeking at test
turns it into a second validation set.

`node scripts/loop.js --skill-dir skills/<name> --suite <prefix>-train-lite --val <prefix>-val-lite --holdout <prefix>-test-lite`
