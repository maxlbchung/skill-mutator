#!/usr/bin/env python3
# Build the cipher-{train,val,test}-lite suites from CipherBank (ACL Findings 2025,
# arXiv 2504.19093).
#
#   python build-suites.py            # expects data/<Algo>.jsonl (see below)
#
# Data: 9 aligned JSONL files (one per cipher algorithm), 262 rows each with an IDENTICAL
# plaintext sequence, downloaded 2026-07-06 from
#   https://huggingface.co/datasets/yu0226/CipherBank/resolve/main/data/<Algo>.jsonl
# (dataset license Apache-2.0; row fields: domain, sub_domain, plaintext, <Algo>=ciphertext).
#
# LITE ONLY — full suites are intentionally not built. Splits must be disjoint by PLAINTEXT
# (every plaintext appears under all 9 ciphers, so reusing one across splits leaks answers),
# which caps the disjoint instance pool at 262 — below the 300 tasks the nominal 60/30/210
# full sizes need. Lite (6/3/21, the standard 2:1:7 ratio) fits comfortably.
#
# Determinism: the dataset has no chronology, so the stable sort key is the shared dataset
# row index (0-261); suitegen.split_chrono over it gives disjoint train/val/test windows
# (rows 0-51 / 52-77 / 78-261) and pick_evenly selects targets inside each window. No RNG,
# no timestamps.
#
# Task shape (mirrors the paper's 3-shot protocol): three demonstration plaintext/ciphertext
# pairs under the SAME unnamed cipher, plus one target ciphertext to decrypt. The three demo
# plaintexts are rows 0-2 (train window), reserved exclusively as demonstration material —
# never a target in any split — so demos leak no answers.
#
# Algorithm coverage (difficulty tiers are editorial, informed by the paper's per-category
# results: substitution/transposition easier than custom ciphers):
#   train (6): one task each on Rot13, Atbash, Reverse, SwapPairs, Vigenere, ParityShift —
#              six distinct transformation families for the loop to learn from.
#   val   (3): Polybius, WordShift, DualAvgCode — the three families train never shows, so
#              the holdout penalizes overfitting to train's specific ciphers.
#   test  (21): all 9 algorithms, mid-heavy (6 easy / 11 medium / 4 hard).

import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER = os.path.join(HERE, "run-eval.py")

ALGOS = ["Atbash", "DualAvgCode", "ParityShift", "Polybius", "Reverse",
         "Rot13", "SwapPairs", "Vigenere", "WordShift"]
DIFFICULTY = {
    "Rot13": "easy", "Atbash": "easy", "Reverse": "easy",
    "SwapPairs": "medium", "Polybius": "medium", "Vigenere": "medium", "WordShift": "medium",
    "DualAvgCode": "hard", "ParityShift": "hard",
}

DEMO_ROWS = [0, 1, 2]  # reserved as demonstration pairs; never targets

QUOTA = {
    "train": ["Rot13", "Atbash", "Reverse", "SwapPairs", "Vigenere", "ParityShift"],
    "val": ["Polybius", "WordShift", "DualAvgCode"],
    # interleaved so neighbouring tasks differ in cipher and difficulty
    "test": ["Rot13", "SwapPairs", "Vigenere", "ParityShift", "Atbash", "Polybius",
             "WordShift", "DualAvgCode", "Reverse", "SwapPairs", "Vigenere", "Rot13",
             "Polybius", "DualAvgCode", "Atbash", "Vigenere", "WordShift", "ParityShift",
             "Reverse", "SwapPairs", "Polybius"],
}

PROMPT = (
    "Task {tid}: task.md shows three example messages, each as a plaintext and its "
    "ciphertext under the SAME secret cipher, followed by one target ciphertext encrypted "
    "the same way. Work out the cipher from the examples, decrypt the target, and write "
    "the recovered plaintext — the exact decrypted text only, no commentary, labels, or "
    "quotes — to output/answer.txt. Grading compares your answer to the true plaintext: "
    "full credit requires an exact match ignoring letter case and whitespace; otherwise "
    "you get partial credit by Levenshtein similarity, so a mostly-right answer beats a "
    "blank one."
)

TASK_MD = """# Decryption task

All messages below were encrypted with the same secret cipher.

## Example 1
plaintext: {p1}
ciphertext: {c1}

## Example 2
plaintext: {p2}
ciphertext: {c2}

## Example 3
plaintext: {p3}
ciphertext: {c3}

## Target
ciphertext: {target}

Recover the target's plaintext.
"""


def load_rows():
    """-> list of 262 dicts: {domain, sub_domain, plaintext, ciphertexts: {algo: ct}}."""
    rows = None
    for algo in ALGOS:
        with open(os.path.join(DATA, algo + ".jsonl"), encoding="utf-8") as f:
            recs = [json.loads(line) for line in f if line.strip()]
        if rows is None:
            rows = [{"domain": r["domain"], "sub_domain": r["sub_domain"],
                     "plaintext": r["plaintext"], "ciphertexts": {}} for r in recs]
        assert len(recs) == len(rows), f"{algo}: row count mismatch"
        for row, r in zip(rows, recs):
            assert r["plaintext"] == row["plaintext"], f"{algo}: plaintext order differs"
            row["ciphertexts"][algo] = r[algo]
    print(f"loaded {len(rows)} aligned rows x {len(ALGOS)} ciphers")
    return rows


def main():
    rows = load_rows()
    indices = list(range(len(rows)))
    windows = dict(zip(["train", "val", "test"], suitegen.split_chrono(indices)))
    assert set(DEMO_ROWS) <= set(windows["train"]), "demo rows must sit in the train window"
    demos = [rows[i] for i in DEMO_ROWS]

    for split in ["train", "val", "test"]:
        quota = QUOTA[split]
        eligible = [i for i in windows[split] if i not in DEMO_ROWS]
        chosen = suitegen.pick_evenly(eligible, len(quota))
        w = suitegen.SuiteWriter(os.path.join(EVAL, f"cipher-{split}-lite"))
        for i, (row_idx, algo) in enumerate(zip(chosen, quota), 1):
            row = rows[row_idx]
            task_md = TASK_MD.format(
                p1=demos[0]["plaintext"], c1=demos[0]["ciphertexts"][algo],
                p2=demos[1]["plaintext"], c2=demos[1]["ciphertexts"][algo],
                p3=demos[2]["plaintext"], c3=demos[2]["ciphertexts"][algo],
                target=row["ciphertexts"][algo],
            )
            w.add_task(
                f"t{i}", PROMPT.format(tid=f"t{i}"),
                model_files={"task.md": task_md},
                grader_files={"expected.json": {"plaintext": row["plaintext"]}},
                required=["answer.txt"],
                meta={
                    "algorithm": algo,
                    "difficulty": DIFFICULTY[algo],
                    "row_index": row_idx,
                    "domain": row["domain"],
                    "sub_domain": row["sub_domain"],
                    "plaintext_chars": len(row["plaintext"]),
                },
            )
        w.finish()
        shutil.copyfile(GRADER, os.path.join(EVAL, f"cipher-{split}-lite", "run-eval.py"))
        print(f"cipher-{split}-lite: grader copied")


if __name__ == "__main__":
    main()
