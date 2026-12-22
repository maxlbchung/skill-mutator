# New benchmark candidates — Haiku 5.5 subject / Opus 5.5 mutator

Research note, 2026-12-07. Scope: which *new* benchmarks to add under
`.claude/skills/benchmark-to-suite` so the loop produces the largest skill-vs-baseline
delta, with `claude-haiku-5-5` as the subject model and `claude-opus-5-5` as the mutator.
No code written; this is a build-order argument.

## 0. Prerequisites before any of this is measurable

**There is no Haiku 5.6.** As of 2026-12-22 the newest Opus and Sonnet are 5.6
(`claude-opus-5-6`, `claude-sonnet-5-6`), but the current Haiku is still
`claude-haiku-5-5`. So the pairing is **Haiku 5.5 subject / Opus 5.6 mutator**, and
`config.json` now reads:

```json
"model": "claude-haiku-5-5",
"mutatorModel": "claude-opus-5-6",
```

Pricing (`pricing.inputPerMTok`, input $/MTok; the repo's `weights.output = 5.0`
reproduces every current model's 5x output multiple exactly): Haiku 5.5 `0.1`,
Opus 5.6 `4.0`, Sonnet 5.6 `2.0`, Fable 5.2 `8.0`. The pre-existing
`claude-opus-4-8` entry said `15.0` and was stale by 3x — Opus 4.8 is $5/$25 — so it
was corrected to `5.0`; any cost figure from a run on that model before 2026-12-22 is
inflated.

Three consequences to plan around:

- **Haiku 5.5 is ~10x cheaper per token than Haiku 4.5** ($0.10 vs $1.00 in). Eval is
  the dominant cost in a run (replicates x tasks x rounds), so medium-tier suites and
  longer runs are now affordable where they weren't. Prefer bigger `val` over more
  rounds.
- Haiku 5.5 bills $0.50/$2.50 above a 100K-token prompt, and the repo's cost model has
  one rate per model. Keep fixtures well under 100K or the cost term understates and
  becomes a prompt-length tax rather than a behavior signal.
- **Every "intended worker tier" note in the existing adapters was written for Haiku
  4.5 and is now stale.** Re-baseline the existing twelve (`--rounds 0`, which runs
  round 0 and the no-skill floor and then stops — seed-vs-bare-agent on the same tasks,
  no mutation spend) before adding anything. A saturated incumbent is a cheaper thing to
  discover than a new adapter is to build.

**`eval/` trees are gitignored, so a fresh clone has no suites.** Each benchmark must be
rebuilt from its `skill-building/build-suites.py`, and all but two need a raw download
first (HuggingFace rows, a GitHub raw file, a Drive zip — the adapter header names the
exact URL and revision). `clean-csv-lite` is the exception that needs no network at all:
it is a generated task family, so it rebuilds from the script alone and is the cheapest
way to prove a model change end to end. `spider` needs `gdown`.

## 0a. Corrected top 3 (2026-12-22) - supersedes the ranking in sections 2 and 4

Checked against the source papers; several claims below were wrong:

- **TestEval is out.** Its overall-coverage task is saturated: GPT-4o-mini already gets
  98.8% line / 97.6% branch. The ~35% figure quoted below is from TestGenEval, a
  different benchmark. Only targeted-path coverage (~70%) has room.
- **DABStep is out.** Ground truth for the main set is hidden behind the leaderboard, so
  the loop cannot grade it locally.
- **ENAMEL's ceiling is 1.0, not 0.517.** 0.517 is HumanEval+'s canonical solutions; the
  expert references score 1.0. Headroom is much larger than stated below.
- **The lua/racket pattern is not proven here.** No run results exist in this clone; only
  the adapters do.
- **ZebraLogic and low-resource languages are at risk of saturating**, because the worker
  has Bash and may write a solver or run the interpreter without any skill.

Picks: **1. ENAMEL, 2. DafnyBench, 3. BIRD mini-dev.** No Haiku 5.5 baseline has been
measured on any of them; pilot each with `--rounds 0` before spending on mutation.

## 1. What actually predicts a large gain

The composite score is eval-dominated, so "biggest gain" means: the baseline fails for a
reason a *document* can fix. Four mechanisms, in descending order of observed leverage:

- **L1 — closed-loop measurable.** The eval metric is computable by the agent itself,
  locally, before it submits. The skill converts a one-shot guess into a measure-fix loop.
  This is the strongest lever available and it is already precedent in this repo: the
  worker has Bash (it writes `output/solution.py` and runs it), and `traceeval`'s prompt
  does not forbid instrumenting the program it is asked to reason about.
- **L2 — solver substitution.** The task is search- or constraint-shaped. The skill tells
  the model to write and run a solver instead of reasoning in tokens. Largest single
  numeric jump, but shallow: once found, there is little left to evolve.
- **L3 — transferable knowledge gap.** Failures are a bounded set of syntax / stdlib /
  convention facts. A `references/` file fixes a long tail at once. This is the pattern
  that already worked twice here (`multipl-lua`, `multipl-racket`) and it is the most
  *durable* gain — it keeps paying across rounds instead of landing in one.
- **L4 — unread manual.** The information needed is in the task's own bundled material
  and the model skips it. The skill enforces reading order and a domain procedure.

Anti-patterns to avoid: raw capability ceilings (no procedure recovers them — the loop
spends its budget on unwinnable cells), and benchmarks whose published instances are
themselves defective (a faulty task headlines the mutator's failure evidence with an
unreachable target, which is what `task-blocklist.json` exists to contain).

## 2. Ranked candidates

| # | Benchmark | Mech. | Grader | Pool | Build cost | Expected delta |
|---|---|---|---|---|---|---|
| 1 | TestEval (coverage-targeted test generation) | L1 | coverage.py fraction | 210 | low | very large |
| 2 | McEval / MultiPL-E low-resource languages | L3 | hidden unit tests | 16K / 19 langs | **lowest** | large, durable |
| 3 | ENAMEL (code efficiency, eff@1) | L1 | timed vs expert ref | 142 | low-med | large |
| 4 | DABStep (hard split) | L4 | exact answer | ~450 | medium | very large, risky |
| 5 | ZebraLogic | L2 | cell-level accuracy | 1000 | low | largest single jump, shallow |
| 6 | DafnyBench | L1 | Dafny verifier | 782 | medium | large |
| 7 | VerilogEval v2 (spec-to-RTL) | L1+L3 | iverilog testbench | 156 | medium | large |
| 8 | TF-Bench (System F type inference) | L3 | mechanical check | — | low | moderate |
| 9 | BIRD mini-dev | L4+L3 | execution accuracy | 500 | medium | moderate (overlaps Spider) |

### 1. TestEval — the best fit in the list

210 Python programs from LeetCode, three task families: overall coverage, targeted
line/branch coverage, targeted path coverage. Grading is `pytest` + `coverage.py`, so
**the metric is natively continuous** — no partial-credit scheme to invent, which is where
most adapters spend their effort. The published finding is that targeted line/branch/path
coverage is still hard for frontier models (a sibling benchmark, TestGenEval, puts GPT-4o
at ~35% average coverage), so there is no saturation risk at the Haiku tier.

Why the gain is large *and* honest: the skill lever is a procedure the baseline model will
not run unprompted — write tests, run `coverage.py`, read the uncovered-line report, write
targeted tests for what's left, iterate until the target line/branch is hit. That is pure
L1, and on top of it sits a real L3 tail (how to force a branch whose guard needs a
specific input shape, path-condition reasoning, fixture discipline). Both layers are
evolvable, so the loop has somewhere to go after round 1.

Build notes: filter to one task family per suite so one grader scores identically
(`run-program` won't fit — this needs a custom grader returning the coverage fraction);
cap per-task runtime; disclose the coverage target in the prompt row (it is part of the
task, not a hidden condition).

### 2. McEval / MultiPL-E low-resource languages — cheapest build, highest confidence

The adapter already exists twice. `skills/multipl-lua/skill-building/build-suites.py`
copies to a new language with a changed runner, and the seed-skill shape
(`SKILL.md` routing to `references/pitfalls.md` + `references/stdlib.md`) is proven on
this exact mechanism. MultiPL-E covers 19 languages; McEval extends to 40 with executable
tests and reports the steep drops on functional and niche languages (Erlang, Tcl) that
make a mid-band Haiku target likely.

Pick 2–3 languages where Haiku 5.5 lands 0.25–0.55 — candidate order: **OCaml, D, Erlang,
Tcl, Fortran**. OCaml and D are classed extremely-low-resource in the MultiPL-E
literature; Lua (already in the repo) is the *high* end of low-resource, so these should
sit below it. Filter McEval's markup languages (JSON/HTML/Markdown are exact-match, not
executable) out of the pool.

Risks: a toolchain install per language; MultiPL-E's changelog notes prompt/test fixes
changed the Julia and D problem sets, so pin a dataset revision in the adapter header.

### 3. ENAMEL — the efficiency axis, immune to contamination

142 HumanEval-derived problems, each with an expert reference solution and stress-test
inputs. `eff@1` is continuous in [0,1], defined against the reference and handling
timeouts as right-censored. The headline: GPT-4 Turbo scored eff@1 0.470 against a 0.517
reference-quality ceiling while its pass@1 was 0.796 — i.e. **correctness is saturated and
efficiency is not**. That is the unusual property worth having here: HumanEval
contamination inflates the correctness term, which is exactly the term we are *not*
measuring, so memorization cannot launder the gradient.

Skill lever: an asymptotic-trap checklist (accidental O(n²) over list membership, repeated
string concatenation, recomputation inside loops, the stdlib primitive that replaces the
hand-written loop) plus "time your solution against the provided stress inputs before
submitting" — L1 again, since the agent can run the timer itself.

Risk to design around: timing on a shared host is noisy. Grade on medians of repeated
runs, or normalize against the reference solution timed in the same process, and expect
the pooled SE in the greedy gate to be wider than on a pass/fail suite.

### 4. DABStep — biggest headroom, highest flooring risk

Real payments data plus a `manual.md` of domain rules; answers are graded by exact match
against a normalizer. The published baseline on the hard split was ~14.55% for the best
model tested, and the public reports of large hard-split gains attribute them to encoding
domain semantics deterministically rather than to a bigger model — which is a description
of what a skill is. L4 in its purest form: the needed rules are *in the task bundle* and
models skip them.

This is the largest potential delta in the list and the likeliest to floor Haiku 5.5 at
zero on the hard split. Mitigation: build mixed-difficulty splits using the benchmark's
own easy/hard label as the `split_hashed_trainval` covariate, and gate the build on a lite
pilot — if the hard subset reads 0.0 at seed, ship easy-heavy quotas and record the tier
as haiku-with-escalation in the suite prose.

### 5. ZebraLogic — the biggest single jump, and the shortest

1,000 puzzles, sizes 2×2 through 6×6 at 40 each (a ready-made difficulty covariate), with
**cell-level accuracy** published alongside puzzle-level — native partial credit. Claude
3.5 Sonnet solved 33.4% overall and 12.4% of hard puzzles; the paper's "curse of
complexity" finding means a model that reasons in-context degrades sharply with grid size,
while a model that writes a constraint solver does not.

So the expected round-1 jump is enormous. Two reasons it is ranked below the others:
the lever is one idea deep (once the skill says "write and run a solver", subsequent rounds
have little to find, and the run's gain curve is a step, not a slope); and this repo
already deleted a synthetic `skills/logic-grid/` (commit `a9454f3`) — read why before
re-treading the ground. ZebraLogic differs in being a published benchmark with a
leaderboard rather than a local generator, which answers the provenance objection but not
the shallowness one.

### 6. DafnyBench

782 programs; the task is to supply enough `assert`/`invariant` hints for the Dafny
verifier to discharge the program, without touching `requires`/`ensures` or using
`{:verify false}`. Best published model+prompt: 68%. The verifier *is* the grader and runs
locally, so L1 applies — and the benchmark's own authors measured that retrying with error
feedback moves the number, which is precisely the procedure a skill can carry. Partial
credit via fraction of assertions/methods discharged. An adjacent study puts
invariant *generation* at up to 78% but invariant *repair* at 16%, so the repair loop is
where the headroom concentrates.

Costs: a .NET/Dafny toolchain in the eval environment, and verifier wall-time per attempt.
Filter the pool by hint count to keep Haiku off the unwinnable tail.

### 7. VerilogEval v2

156 spec-to-RTL problems with an official hidden-testbench harness (Icarus Verilog
installs from apt). GPT-4o is at 63% and a 6.7B domain model at 34%, which brackets Haiku
5.5 plausibly in the mid band. Dual lever: an HDL pitfalls reference (blocking vs
non-blocking assignment, sensitivity lists, width and sign extension, unintended latch
inference) is textbook L3, and "write your own testbench and simulate before submitting"
is L1. Pool size caps this at the medium tier.

### 8. TF-Bench

System F type inference in Haskell; signatures are uniquely determined and mechanically
checkable. Claude 3.7 Sonnet reached 55.85% on the pure variant, so Haiku 5.5 should sit
comfortably mid-band or below. Narrow, but cheap and very knowledge-shaped.

### 9. BIRD mini-dev

500 pairs over 11 databases with an oracle `evidence` field; execution accuracy. Harder
than Spider and the gain is procedural (read the evidence, inspect the schema, probe the
DB with cheap queries, validate before answering). Ranked last only because
`skills/spider` already occupies the text-to-SQL slot — the marginal information from a
second SQL benchmark is low relative to opening a new modality.

## 3. Rejected, with reasons

- **SciCode** — capability ceiling at this tier: frontier models were at 4.6% pass@1 on
  main problems and a 7B model at 0.4%. (Worth revisiting for the opus/fable tier, and
  note the 2026 SciCode-Verified correction lifts frontier main-problem scores to 69–92%,
  which changes the calculus for a stronger subject model.)
- **HumanEval / HumanEvalFix** — saturated; frontier pass@1 is 96–98% and the tests are
  known to be thin (HumanEval+ rejected 16/16 hand-written faulty solutions that HumanEval
  partly passed).
- **BFCL v4** — an Epoch AI audit (Sep 2026) rates it "Flawed": almost half of sampled
  questions had at least one defect. That is a blocklist-sized problem, not an entry-sized
  one.
- **MatPlotBench / Plot2Code / anything SVG- or figure-judged** — LLM or visual judge,
  excluded by the determinism requirement.
- **Terminal-Bench 2.0, SWE-bench and relatives** — Docker per task and agent sessions far
  longer than `maxTurns: 50`; the cost per round swamps the signal.
- **KernelBench** — needs a GPU.
- **τ-bench / τ²-bench** — DB-state grading is deterministic, but the user simulator is an
  LLM in the loop, so cell variance is no longer the subject model's variance. Policy
  adherence is otherwise an excellent skill target; revisit if the simulator can be
  frozen to recorded transcripts.
- **CRUXEval and other execution-prediction sets** — the worker has Bash, so the answer is
  one `python -c` away. The measured gain would be real and meaningless. (This is the same
  family as `traceeval`, which survives it because the *naming convention* — module-qualified
  paths, numbered lambda frames, when `__init__` counts — is the actual difficulty and is
  not recoverable by running the program alone. Any new candidate in this family needs an
  equivalent irreducible core, or it is a loophole.)
- **Multiple-choice table/QA sets** — excluded by the skill's own rules (memorization, not
  procedure).

## 4. Recommended build order

1. **Re-baseline the existing twelve** on Haiku 5.5, lite tier, no skill. Cheap now, and it
   tells you which incumbents have saturated — possibly a larger immediate win than any
   new adapter.
2. **TestEval** — best mechanism fit, native continuous metric, two evolvable layers.
3. **One or two low-resource languages** (OCaml first, then D or Erlang) — near-zero build
   risk, proven seed-skill shape, durable gains.
4. **ENAMEL** — opens the efficiency axis, which no suite in the repo currently measures
   and which contamination cannot inflate.

Hold DABStep and ZebraLogic as the high-variance pair: DABStep for the largest headroom
once a lite pilot proves Haiku 5.5 does not floor, ZebraLogic only if a one-round step
change is the thing being demonstrated.

## Sources

- TestEval: [arXiv 2406.04531](https://arxiv.org/abs/2406.04531v2) · [repo](https://github.com/LLM4SoftwareTesting/TestEval) · TestGenEval: [arXiv 2410.00752](https://arxiv.org/html/2410.00752v2)
- MultiPL-E: [arXiv 2208.08227](https://arxiv.org/pdf/2208.08227) · MultiPL-T / low-resource transfer: [arXiv 2308.09895](https://arxiv.org/pdf/2308.09895) · McEval: [arXiv 2406.07436](https://arxiv.org/html/2406.07436v1)
- ENAMEL: [arXiv 2406.06647](https://arxiv.org/html/2406.06647v4) · EffiBench-X (contamination note): [arXiv 2505.13004](https://arxiv.org/html/2505.13004v1)
- DABStep: [arXiv 2506.23719](https://arxiv.org/html/2506.23719v1) · [Adyen](https://www.adyen.com/knowledge-hub/data-agent-benchmark-for-multi-step-reasoning)
- ZebraLogic: [arXiv 2502.01100](https://arxiv.org/html/2502.01100v2) · [launch post](https://huggingface.co/blog/yuchenlin/zebra-logic)
- DafnyBench: [arXiv 2406.08467](https://arxiv.org/html/2406.08467v1) · loop-invariant study: [arXiv 2511.06552](https://arxiv.org/html/2511.06552v1)
- VerilogEval v2: [arXiv 2408.11053](https://arxiv.org/html/2408.11053v2) · [NVlabs/verilog-eval](https://github.com/NVlabs/verilog-eval)
- TF-Bench: [arXiv 2509.23686](https://arxiv.org/html/2509.23686v2)
- BIRD mini-dev: [bird-bench/mini_dev](https://github.com/bird-bench/mini_dev)
- SciCode: [arXiv 2407.13168](https://arxiv.org/pdf/2407.13168) · SciCode-Verified: [arXiv 2608.04975](https://arxiv.org/pdf/2608.04975)
- BFCL audit: [Epoch AI](https://epoch.ai/benchmarks/berkeley-function-calling-leaderboard/review)
- HumanEval saturation: [codesota](https://codesota.com/benchmark/humaneval)
