#!/usr/bin/env python3
# Build the lcb-{train,val,test}-{small,medium} suites from LiveCodeBench (code_generation_lite).
#
#   python build-suites.py            # expects data/test*.jsonl (see below)
#
# Data slices (one file per release, newest problems in the highest number):
#   https://huggingface.co/datasets/livecodebench/code_generation_lite/resolve/main/test3.jsonl
#   .../test4.jsonl  .../test5.jsonl  .../test6.jsonl
# We read every data/test*.jsonl present, keep only AtCoder stdin/stdout problems (one uniform
# grader, no LeetCode-style functional harness), dedupe by question_id, sort oldest→newest by
# (contest_date, question_id), and take the NEWEST `POOL` problems so the whole pool is as
# recent as possible. test4/5/6 alone hold only 282 AtCoder
# problems — test3 is needed to fill the pool to the full 300 (it only extends the pool at the
# OLD end; the newest problems are unaffected), so the suites hit the preset sizes exactly.
#
# Splits (deterministic, no RNG): suitegen.split_hashed_trainval at 1:1:3 over the pool. The
# TEST window (3/5 of the pool) is a sha256 shuffle of question_id cut exactly as split_hashed
# cuts it, so test membership never moves when train/val are re-cut. The train+val remainder
# (~120) is dealt round-robin 1:1 in (difficulty, contest_date, salted sha256) order, so train
# and val carry matched difficulty and date profiles instead of one hash order's
# single draw. Val matches train in size because it gates KEEP/REJECT every round. Suites ship
# at the small (10/10/30) and medium (20/20/60) tiers: medium is
# picked evenly over the (difficulty, date)-ordered splits — a difficulty-stratified sample —
# and small is picked evenly from medium, a nested subset, so small predicts medium. If fewer
# than POOL problems are available, tier counts clamp to the split windows.
# Instances recorded in skill-building/task-blocklist.json are excluded before splitting, and so
# is any problem the grader cannot judge:
#   - statements that accept a numeric tolerance or any of several answers (UNGRADABLE below) —
#     the grader compares stdout exactly, so a correct program can score 0;
#   - problems left with fewer than MIN_HIDDEN hidden tests under the size caps;
#   - problems where printing one constant passes more than MAX_CONSTANT of the hidden tests.
# Hidden tests are the PRIVATE cases only. The public samples are in the agent's cell; counting
# them let a program that hardcodes the samples score up to 1.0.
#
# Contamination: the subject model's (Haiku 4.5) cutoff is ~Feb 2025 and the pool spans
# mid-2024 → Apr 2025; the hash cut scatters the post-cutoff tail across all three splits.
# Absolute scores may be inflated by memorization — the loop's metric is the skill-induced
# DELTA, and each fixture's meta.json carries contest_date so post-cutoff-only slices can be
# analyzed separately.
#
# eval/ is fully gitignored, so this script regenerates EVERYTHING in a suite dir — fixtures,
# tasks.jsonl, the grader (copied from the benchmark-to-suite run-program template), and the
# suite.md prose (lesson of the previous rebuild: hand-written suite.md files went stale and
# kept describing the retired chrono split).
#
# Private test cases are base64+zlib+PICKLE — decoded via suitegen's primitives-only
# unpickler (never raw pickle.loads; the payload is a bare JSON string).

import glob
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER = os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite",
                      "scripts", "graders", "run-program.py")

POOL = 300
RATIO = (1, 1, 3)
TIERS = {
    "small":  {"train": 10, "val": 10, "test": 30},
    "medium": {"train": 20, "val": 20, "test": 60},
}
DIFF_RANK = {"easy": 0, "medium": 1, "hard": 2}
MAX_TESTS = 20
MAX_BYTES = 10_000_000       # per task
MAX_TEST_BYTES = 3_000_000   # per test
MIN_HIDDEN = 5
MAX_CONSTANT = 0.8

# Statement wording that means more than one stdout is correct.
UNGRADABLE = re.compile(
    r"(absolute|relative) error|absolute (or|and) relative|relative (or|and) absolute"
    r"|any (one )?of them\b|(multiple|several) (possible )?(solutions|answers|ways)[^.]*\bany"
    r"|\bany (such|valid|correct|optimal)\b[^.]*\b(accepted|printed|output|correct)"
    r"|(considered correct|will be accepted|is accepted)", re.I)

PROMPT = (
    "Problem {tid}: solve the competitive programming problem described in question.txt. "
    "Write a complete Python 3 program to output/solution.py that reads the described input "
    "from stdin and prints the required output to stdout — no extra prompts or labels, and "
    "print exactly the format the statement asks for. The statement's sample tests are in "
    "public_tests.txt so you can check your program before finishing. Your program is graded "
    "against hidden tests (which include edge cases and large inputs) with a 12-second limit "
    "per test, so mind the algorithmic complexity implied by the stated constraints."
)

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
min_hidden_tests: 5
---

# {suite} — AtCoder program synthesis vs hidden tests ({split_u} split, {size_u} tier)

Provenance: LiveCodeBench `code_generation_lite` (HuggingFace
`datasets/livecodebench/code_generation_lite`, slices test3/test4/test5/test6.jsonl — exact
URLs in `skill-building/build-suites.py`). Filtered to AtCoder stdin/stdout problems only
(one uniform run-the-program grader; LeetCode-style functional-call problems are dropped),
deduped by question_id; the pool is the {pool} gradable problems (see Grading) among the
newest 300, spanning {pool_dates}.

Selection rule (deterministic, no RNG): suitegen.split_hashed_trainval at a 1:1:3
train:val:test ratio ({windows}). The test window is a sha256 shuffle of question_id, cut
exactly as split_hashed cuts it, so test membership is fixed independent of the train/val
boundary; the train+val remainder is dealt round-robin 1:1 in (difficulty, contest_date,
salted sha256) order, so train and val carry matched difficulty and date profiles.
Instances in skill-building/task-blocklist.json are excluded before splitting. Tier
picks (medium {med_counts}, small nested inside medium) run via pick_evenly over the
(difficulty, date)-ordered lists, so every suite is a difficulty-stratified sample of its
split. This suite: {n} tasks — {diff} — contest dates {dates}.

Contamination: the subject model's (Haiku 4.5) training cutoff is ~Feb 2025; the hash cut
scatters the post-cutoff tail across all three splits, so absolute scores may be inflated
by memorization. The loop's metric is the skill-induced DELTA, and each fixture's
meta.json carries contest_date so post-cutoff-only slices can be analyzed separately.

Grading (`run-eval.py`, no LLM judge): the deliverable output/solution.py is run with the
grading Python against each hidden test — stdin from file, 12 s limit per test — and stdout
is compared exactly after whitespace normalization (rstrip each line, drop trailing blanks).
Hidden tests are the problem's PRIVATE cases, less any that repeat a sample or expect no
output at all (the public samples are visible to the agent and
not scored), up to 20 per task spread evenly over input size including the largest under
3 MB, 10 MB per task (`suitegen.cap_tests`; meta.json records tests_kept/tests_available).
Problems with fewer than 5 hidden tests left, with one answer to over 80% of them, or whose
statement accepts a tolerance or any of several answers, are excluded before splitting. Continuous partial
credit is `pass_rate` (fraction of tests passed); the all-or-nothing test is `solved` (1.0
iff every test passes). Missing or crashing solutions score 0 instead of raising. The cell
score is the mean of the two.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability (how to solve the problem) lives in the skill under
evaluation. tests.json is a grader file: never declared as a task input, so the harness never
provisions it into the agent's cell.
"""


def load_pool():
    files = sorted(glob.glob(os.path.join(DATA, "test*.jsonl")))
    if not files:
        sys.exit(f"no data/test*.jsonl found — download slices from the HF repo (see header)")
    seen, pool = set(), []
    for path in files:
        with open(path, encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                p = json.loads(line)
                if p["platform"] != "atcoder" or p["question_id"] in seen:
                    continue
                seen.add(p["question_id"])
                pool.append(p)
        print(f"  {os.path.basename(path)}: pool now {len(pool)} atcoder problems")
    pool.sort(key=lambda p: (p["contest_date"], p["question_id"]))
    return pool[-POOL:]


def problem_files(p):
    public = json.loads(p["public_test_cases"])
    private = suitegen.decode_b64_zlib_pickle_json(p["private_test_cases"])
    assert all(t["testtype"] == "stdin" for t in public + private), p["question_id"]
    # Not hidden tests: a private case that repeats a sample, and one a silent program passes.
    seen = {" ".join(t["input"].split()) for t in public}
    kept, total = suitegen.cap_tests(
        [{"input": t["input"], "output": t["output"]} for t in private
         if t["output"].strip() and " ".join(t["input"].split()) not in seen],
        max_tests=MAX_TESTS, max_bytes=MAX_BYTES, max_test_bytes=MAX_TEST_BYTES)

    samples = []
    for j, t in enumerate(public, 1):
        samples.append(f"=== sample {j} input ===\n{t['input'].rstrip(chr(10))}\n"
                       f"=== sample {j} expected output ===\n{t['output'].rstrip(chr(10))}\n")

    model_files = {
        "question.txt": p["question_title"].strip() + "\n\n" + p["question_content"].strip() + "\n",
        "public_tests.txt": "".join(samples),
    }
    grader_files = {"tests.json": {"tests": kept}}
    return model_files, grader_files, len(kept), total


def gradable(pool):
    kept = []
    for p in pool:
        m = UNGRADABLE.search(p["question_content"])
        if m:
            print(f"  UNGRADABLE {p['question_id']}: statement says \"{m.group(0)}\"")
            continue
        answers = [" ".join(t["output"].split()) for t in problem_files(p)[1]["tests.json"]["tests"]]
        common = max(map(answers.count, answers), default=0)
        if len(answers) < MIN_HIDDEN:
            print(f"  TOO FEW HIDDEN TESTS {p['question_id']}: {len(answers)} fit the size caps")
        elif common > MAX_CONSTANT * len(answers):
            print(f"  ONE ANSWER {p['question_id']}: a constant passes {common}/{len(answers)} hidden tests")
        else:
            kept.append(p)
    return kept


def compute_plan(skill_dir):
    """The SELECTION: blocklist-filter, split, tier. Runs only on --redeal or a first
    build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(load_pool(), lambda p: p["question_id"],
                                    suitegen.load_blocklist(skill_dir))
    pool = gradable(pool)
    print(f"{len(pool)} gradable problems of the newest {POOL}")
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda p: p["question_id"], ratio=RATIO,
        key=lambda p: (DIFF_RANK[p["difficulty"]], p["contest_date"]))))
    extra = {
        "windows": ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]),
        "pool": len(pool),
        "pool_dates": f"{pool[0]['contest_date'][:10]} → {pool[-1]['contest_date'][:10]}",
    }
    print(f"splits: {extra['windows']}")
    plan = {}
    for split in ["train", "val", "test"]:
        medium = suitegen.pick_evenly(windows[split], min(TIERS["medium"][split], len(windows[split])))
        plan[f"lcb-{split}-medium"] = medium
        plan[f"lcb-{split}-small"] = suitegen.pick_evenly(medium, min(TIERS["small"][split], len(medium)))
    return plan, extra


def plan_from_manifest(doc):
    """Rebuild exactly the recorded selection; a recorded id missing from the raw data is a
    hard error (upstream drift or wrong slice files)."""
    by_id = {str(p["question_id"]): p for p in load_pool()}
    plan = {}
    for suite, entries in doc["suites"].items():
        missing = [e["id"] for e in entries if str(e["id"]) not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — re-fetch the "
                     f"recorded slices, or --redeal deliberately")
        plan[suite] = [by_id[str(e["id"])] for e in entries]
    return plan, doc["extra"]


def main():
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    if manifest is None:
        plan, extra = compute_plan(skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan, extra = plan_from_manifest(manifest)
    med_counts = "/".join(str(TIERS["medium"][s]) for s in ["train", "val", "test"])

    record = {}
    for split in ["train", "val", "test"]:
        for size in ["medium", "small"]:
            suite = f"lcb-{split}-{size}"
            chosen = plan[suite]
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, p in enumerate(chosen, 1):
                model_files, grader_files, n_kept, total = problem_files(p)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": str(p["question_id"]), "sha": sha})
                w.add_task(
                    f"t{i}", PROMPT.format(tid=f"t{i}"),
                    model_files=model_files,
                    grader_files=grader_files,
                    required=["solution.py"],
                    meta={
                        "question_id": p["question_id"],
                        "contest_id": p["contest_id"],
                        "contest_date": p["contest_date"],
                        "difficulty": p["difficulty"],
                        "tests_kept": n_kept,
                        "hidden_tests": n_kept,
                        "tests_available": total,
                    },
                )
            w.finish()
            shutil.copyfile(GRADER, os.path.join(sdir, "run-eval.py"))
            dates = sorted(p["contest_date"][:10] for p in chosen)
            diff = " / ".join(f"{d} {sum(1 for p in chosen if p['difficulty'] == d)}"
                              for d in ["easy", "medium", "hard"])
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split=split, split_u=split.upper(),
                                        size_u=size.upper(), pool=extra["pool"],
                                        pool_dates=extra["pool_dates"],
                                        windows=extra["windows"], med_counts=med_counts,
                                        n=len(chosen), diff=diff,
                                        dates=f"{dates[0]} → {dates[-1]}"))
            print(f"{suite}: grader + suite.md written ({diff})")
    if manifest is None:
        suitegen.write_manifest(skill_dir, "livecodebench", record, extra)


if __name__ == "__main__":
    main()
