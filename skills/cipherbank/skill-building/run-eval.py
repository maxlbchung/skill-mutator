#!/usr/bin/env python3
"""Suite grader for the cipher-* (cipherbank) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/answer.txt (the decrypted plaintext, nothing
else). The answer key is fixtures/<task-id>/expected.json ({"plaintext", "ciphertext"}) — a grader
file, never declared as a task input, so the harness never provisions it into the cell.

Scoring mirrors the CipherBank evaluation (arXiv 2504.19093): its compare_strings removes
spaces and compares case-insensitively, so both strings are normalized by stripping ALL
whitespace and lowercasing. Two tests are emitted:

    levenshtein_similarity   continuous partial credit: s = 1 - editdist/max(len), rescaled to
                             max(0, (s - c) / (1 - c)) where c is the undecrypted ciphertext's
                             own similarity (0.6 for some ciphers) — copying it out earns 0
    solved                   all-or-nothing: 1.0 iff the normalized strings are identical

Missing, empty, or undecodable output (or a directory in its place) scores 0 with a naming
detail. Exit code 3 with NO result means the answer key is missing or broken — the suite's
fault, retried by the harness, never scored.
Deterministic, self-contained, no LLM judge. The source of truth is
skill-building/run-eval.py; build-suites.py copies it into every suite dir.
"""

import json
import os
import sys

DELIVERABLE = "answer.txt"


def norm(s):
    return "".join(s.split()).lower()


def levenshtein(a, b):
    if a == b:
        return 0
    if not a or not b:
        return len(a) or len(b)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def similarity(a, b):
    return 1.0 - levenshtein(a, b) / max(len(a), len(b))


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    key = os.path.join("fixtures", task_id, "expected.json")
    try:
        with open(key, encoding="utf-8") as f:
            doc = json.load(f)
        expected, ciphertext = norm(doc["plaintext"]), norm(doc["ciphertext"])
        assert expected and ciphertext and expected != ciphertext, "nothing to decrypt"
    except (OSError, ValueError, KeyError, TypeError, AttributeError, AssertionError) as e:
        print("INFRA: answer key %s is missing or broken: %r" % (key, e), file=sys.stderr)
        sys.exit(3)

    produced, detail = "", None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.isfile(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        try:
            with open(deliverable, encoding="utf-8-sig") as f:  # tolerate a BOM
                produced = norm(f.read(1_000_000))
            if not produced:
                detail = "output/%s is empty" % DELIVERABLE
            elif len(produced) > 20 * len(expected):  # not worth a quadratic compare
                produced, detail = "", "output/%s is far longer than any answer" % DELIVERABLE
        except UnicodeDecodeError as e:
            detail = "output/%s is not UTF-8: %s" % (DELIVERABLE, e)

    credit = 0.0
    if produced:
        raw, floor = similarity(expected, produced), similarity(expected, ciphertext)
        credit = max(0.0, (raw - floor) / (1.0 - floor))
        detail = "similarity %.3f to the plaintext (the undecrypted ciphertext has %.3f)" % (raw, floor)
    solved = 1.0 if produced == expected else 0.0
    summary = detail
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "levenshtein_similarity", "score": round(credit, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
