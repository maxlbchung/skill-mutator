#!/usr/bin/env python3
# Build the lcb-{train,val,test}-{lite,full} suites from LiveCodeBench (code_generation_lite).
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
# Splits (deterministic, no RNG): suitegen.split_hashed at 2:1:7 over the pool — a sha256
# shuffle of question_id, so split membership is uncorrelated with contest date or the
# difficulty drift that rides on it. FULL suites take a split in its entirety (60/30/210 at
# POOL=300); LITE suites (6/3/21, ~30 total) are picked evenly from the full suite's tasks —
# a nested subset, so lite scores predict full. If fewer than POOL problems are available,
# all counts scale down proportionally (ratio preserved).
#
# Contamination: the subject model's (Haiku 4.5) cutoff is ~Feb 2025 and the pool spans
# mid-2024 → Apr 2025, so most of every split predates the cutoff regardless of assignment —
# chronological windows never bought real post-cutoff isolation here (only the tail of the
# newest window postdated it). Absolute scores may be inflated by memorization — the loop's
# metric is the skill-induced DELTA, and each fixture's meta.json carries contest_date so
# post-cutoff-only slices can be analyzed separately.
#
# Private test cases are base64+zlib+PICKLE — decoded via suitegen's primitives-only
# unpickler (never raw pickle.loads; the payload is a bare JSON string).

import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))

POOL = 300
RATIO = (2, 1, 7)
LITE = {"train": 6, "val": 3, "test": 21}
MAX_TESTS = 25
MAX_BYTES = 2_000_000

PROMPT = (
    "Problem {tid}: solve the competitive programming problem described in question.txt. "
    "Write a complete Python 3 program to output/solution.py that reads the described input "
    "from stdin and prints the required output to stdout — no extra prompts or labels, and "
    "print exactly the format the statement asks for. The statement's sample tests are in "
    "public_tests.txt so you can check your program before finishing. Your program is graded "
    "against hidden tests (which include edge cases and large inputs) with a 12-second limit "
    "per test, so mind the algorithmic complexity implied by the stated constraints."
)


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


def add_problem(writer, tid, p):
    public = json.loads(p["public_test_cases"])
    private = suitegen.decode_b64_zlib_pickle_json(p["private_test_cases"])
    assert all(t["testtype"] == "stdin" for t in public + private), p["question_id"]
    kept, total = suitegen.cap_tests(
        [{"input": t["input"], "output": t["output"]} for t in public + private],
        max_tests=MAX_TESTS, max_bytes=MAX_BYTES)

    samples = []
    for j, t in enumerate(public, 1):
        samples.append(f"=== sample {j} input ===\n{t['input'].rstrip(chr(10))}\n"
                       f"=== sample {j} expected output ===\n{t['output'].rstrip(chr(10))}\n")

    writer.add_task(
        tid, PROMPT.format(tid=tid),
        model_files={
            "question.txt": p["question_title"].strip() + "\n\n" + p["question_content"].strip() + "\n",
            "public_tests.txt": "".join(samples),
        },
        grader_files={"tests.json": {"tests": kept}},
        required=["solution.py"],
        meta={
            "question_id": p["question_id"],
            "contest_id": p["contest_id"],
            "contest_date": p["contest_date"],
            "difficulty": p["difficulty"],
            "tests_kept": len(kept),
            "tests_available": total,
        },
    )


def main():
    pool = load_pool()
    scale = len(pool) / POOL
    if scale < 1:
        print(f"pool has only {len(pool)} problems — scaling full suites to {scale:.0%} of nominal")
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed(pool, id_of=lambda p: p["question_id"], ratio=RATIO)))

    for split in ["train", "val", "test"]:
        full = windows[split]
        lite = suitegen.pick_evenly(full, min(LITE[split], len(full)))
        for size, chosen in [("full", full), ("lite", lite)]:
            w = suitegen.SuiteWriter(os.path.join(EVAL, f"lcb-{split}-{size}"))
            for i, p in enumerate(chosen, 1):
                add_problem(w, f"t{i}", p)
            w.finish()


if __name__ == "__main__":
    main()
