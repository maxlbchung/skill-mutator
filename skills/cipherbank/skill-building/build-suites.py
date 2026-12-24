#!/usr/bin/env python3
# Build the cipher-{train,val,test}-{lite,medium} suites from CipherBank (ACL Findings 2025,
# arXiv 2504.19093).
#
#   python build-suites.py            # expects data/<Algo>.jsonl (see below)
#
# Data: 9 aligned JSONL files (one per cipher algorithm), 262 rows each with an IDENTICAL
# plaintext sequence, downloaded 2026-07-06 from
#   https://huggingface.co/datasets/yu0226/CipherBank/resolve/main/data/<Algo>.jsonl
# (dataset license Apache-2.0; row fields: domain, sub_domain, plaintext, <Algo>=ciphertext).
#
# Splits must be disjoint by PLAINTEXT (every plaintext appears under all 9 ciphers, so reusing
# one across splits leaks answers), which leaves 259 instances: enough for the medium tier
# (20/20/60). Lite (6/6/18) is a nested subset.
#
# Determinism: the stable id is the shared dataset row index (0-261).
# suitegen.split_hashed_trainval over it (sha256 shuffles — no RNG, no timestamps) at 1:1:3
# deals train and val round-robin in plaintext-length order, so both carry the same length
# profile; pick_evenly then selects targets inside each split. Rows recorded in
# skill-building/task-blocklist.json are excluded before splitting.
#
# Task shape (mirrors the paper's 3-shot protocol): three demonstration plaintext/ciphertext
# pairs under the SAME unnamed cipher, plus one target ciphertext to decrypt. The three demo
# plaintexts are rows 0-2, removed from the pool before splitting and reserved exclusively as
# demonstration material — never a target in any split — so demos leak no answers.
#
# Algorithm coverage:
#   train, val   the same six ciphers in the same proportions (SEEN), on different messages.
#                Val gates KEEP/REJECT: it must be able to register what train teaches. Under
#                an earlier deal val held only ciphers absent from train, so a real gain on
#                the trained ciphers read as zero at the gate.
#   test         all nine; HELD_OUT appears nowhere else, so comparing the two groups (each
#                fixture's meta.json has `held_out`) measures transfer to unseen ciphers.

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

SEEN = ["Rot13", "SwapPairs", "Vigenere", "ParityShift", "Atbash", "Reverse"]
HELD_OUT = ["Polybius", "WordShift", "DualAvgCode"]
MIX = {"train": SEEN, "val": SEEN,
       "test": ["Rot13", "SwapPairs", "Polybius", "Vigenere", "ParityShift", "WordShift",
                "Atbash", "Reverse", "DualAvgCode"]}
ALGOS = sorted(MIX["test"])
# Editorial tiers, informed by the paper's per-category results.
DIFFICULTY = {
    "Rot13": "easy", "Atbash": "easy", "Reverse": "easy",
    "SwapPairs": "medium", "Polybius": "medium", "Vigenere": "medium", "WordShift": "medium",
    "DualAvgCode": "hard", "ParityShift": "hard",
}

DEMO_ROWS = [0, 1, 2]  # reserved as demonstration pairs; never targets

RATIO = (1, 1, 3)
MEDIUM = {"train": 20, "val": 20, "test": 60}
LITE_PER_CIPHER = {"train": 1, "val": 1, "test": 2}   # 6/6/18

PROMPT = (
    "Task {tid}: task.md shows three example messages, each as a plaintext and its "
    "ciphertext under the SAME secret cipher, followed by one target ciphertext encrypted "
    "the same way. Work out the cipher from the examples, decrypt the target, and write "
    "the recovered plaintext — the exact decrypted text only, no commentary, labels, or "
    "quotes — to output/answer.txt. Grading compares your answer to the true plaintext: "
    "full credit requires an exact match ignoring letter case and whitespace; otherwise "
    "you get partial credit by how much closer (Levenshtein similarity) your answer is to "
    "the plaintext than the undecrypted ciphertext is, so a mostly-right answer beats a "
    "blank one."
)

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
min_hidden_tests: 1
---

# {suite} — CipherBank classical-cipher decryption ({split_u} split, {size_u} size)

Provenance: CipherBank (ACL Findings 2025, arXiv 2504.19093), HuggingFace
`datasets/yu0226/CipherBank` (Apache-2.0): 262 plaintexts, each enciphered by 9 algorithms.
Each task shows three plaintext/ciphertext pairs under one unnamed cipher (dataset rows 0-2,
reserved for this) and one target ciphertext to decrypt.

Selection (deterministic, no RNG): splits are disjoint by plaintext row, dealt 1:1:3 by
suitegen.split_hashed_trainval in plaintext-length order. Train and val hold the same six
ciphers in the same proportions; test holds all nine, three of which ({held}) appear
nowhere else. Lite is a nested subset of medium with every cipher of the split in it.
This suite: {n} tasks — {mix}.

Grading (run-eval.py, no LLM judge): the paper's case- and whitespace-insensitive compare.
`levenshtein_similarity` = similarity to the plaintext, rescaled so that handing back the
undecrypted ciphertext scores 0; `solved` = 1.0 iff identical. Missing or unreadable output
scores 0; a broken fixture exits 3 and is never scored.

This prose is human-only — it is never sent to the model.
"""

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


def cipher_files(rows, demos, row_idx, algo):
    row = rows[row_idx]
    task_md = TASK_MD.format(
        p1=demos[0]["plaintext"], c1=demos[0]["ciphertexts"][algo],
        p2=demos[1]["plaintext"], c2=demos[1]["ciphertexts"][algo],
        p3=demos[2]["plaintext"], c3=demos[2]["ciphertexts"][algo],
        target=row["ciphertexts"][algo],
    )
    return {"task.md": task_md}, {"expected.json": {"plaintext": row["plaintext"],
                                                    "ciphertext": row["ciphertexts"][algo]}}


def main():
    rows = load_rows()
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    demos = [rows[i] for i in DEMO_ROWS]

    if manifest is None:
        # The SELECTION — runs only on --redeal or a first build
        indices = [i for i in range(len(rows)) if i not in DEMO_ROWS]  # demo rows are never targets
        indices = suitegen.apply_blocklist(indices, lambda i: i, suitegen.load_blocklist(skill_dir))
        windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
            indices, id_of=lambda i: i, ratio=RATIO, key=lambda i: len(rows[i]["plaintext"]))))
        plan = {}
        for split in ["train", "val", "test"]:
            mix = MIX[split]
            # Dealing the ciphers round-robin over a length-ordered list gives each the same
            # spread of message lengths.
            medium = [(row, mix[k % len(mix)]) for k, row in
                      enumerate(suitegen.pick_evenly(windows[split], MEDIUM[split]))]
            blocks = MEDIUM[split] // len(mix)   # full rounds of the mix
            lite = sorted(c + len(mix) * ((c + m * 3) % blocks)   # cipher c, from varied lengths
                          for m in range(LITE_PER_CIPHER[split]) for c in range(len(mix)))
            plan[f"cipher-{split}-medium"] = medium
            plan[f"cipher-{split}-lite"] = [medium[k] for k in lite]
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan = {}
        for suite, entries in manifest["suites"].items():
            missing = [e["id"] for e in entries if not (0 <= int(e["id"]) < len(rows))]
            if missing:
                sys.exit(f"{suite}: manifest row indices {missing} not in raw data — "
                         f"re-fetch the recorded files, or --redeal deliberately")
            plan[suite] = [(int(e["id"]), e["algorithm"]) for e in entries]

    record = {}
    for suite, tasks in plan.items():
        _, split, size = suite.split("-")
        sdir = os.path.join(EVAL, suite)
        w = suitegen.SuiteWriter(sdir)
        record[suite] = []
        for i, (row_idx, algo) in enumerate(tasks, 1):
            model_files, grader_files = cipher_files(rows, demos, row_idx, algo)
            sha = suitegen.task_sha(model_files, grader_files)
            if manifest is not None:
                suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
            record[suite].append({"id": row_idx, "algorithm": algo, "sha": sha})
            row = rows[row_idx]
            w.add_task(
                f"t{i}", PROMPT.format(tid=f"t{i}"),
                model_files=model_files,
                grader_files=grader_files,
                required=["answer.txt"],
                meta={
                    "algorithm": algo,
                    "difficulty": DIFFICULTY[algo],
                    "held_out": algo in HELD_OUT,
                    "hidden_tests": 1,
                    "row_index": row_idx,
                    "domain": row["domain"],
                    "sub_domain": row["sub_domain"],
                    "plaintext_chars": len(row["plaintext"]),
                },
            )
            suitegen.write_gold(sdir, f"t{i}", "answer.txt", row["plaintext"])
        w.finish()
        shutil.copyfile(GRADER, os.path.join(sdir, "run-eval.py"))
        mix = ", ".join(f"{a} {sum(1 for _, x in tasks if x == a)}" for a in MIX[split])
        with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(SUITE_MD.format(suite=suite, split=split, split_u=split.upper(), size_u=size.upper(),
                                    held=", ".join(HELD_OUT), n=len(tasks), mix=mix))
        print(f"{suite}: grader + suite.md written ({mix})")
    if manifest is None:
        suitegen.write_manifest(skill_dir, "cipherbank", record)


if __name__ == "__main__":
    main()
