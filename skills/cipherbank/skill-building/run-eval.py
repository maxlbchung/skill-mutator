#!/usr/bin/env python3
"""Suite grader for the cipher-* (cipherbank) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/answer.txt (the decrypted plaintext, nothing
else). The answer key is fixtures/<task-id>/expected.json ({"plaintext": ...}) — a grader
file, never declared as a task input, so the harness never provisions it into the cell.

Scoring mirrors the CipherBank evaluation (arXiv 2504.19093): its compare_strings removes
spaces and compares case-insensitively, so both strings are normalized by stripping ALL
whitespace and lowercasing. Two tests are emitted:

    levenshtein_similarity   continuous partial credit: 1 - editdist/max(len), normalized
    solved                   all-or-nothing: 1.0 iff the normalized strings are identical

Missing, empty, or undecodable output scores 0 with a naming detail — never raises.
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


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "expected.json"), encoding="utf-8") as f:
        expected = norm(json.load(f)["plaintext"])
    assert expected, "answer key is empty after normalization"

    produced, detail = "", None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        with open(deliverable, encoding="utf-8", errors="replace") as f:
            produced = norm(f.read())
        if not produced:
            detail = "output/%s is empty" % DELIVERABLE

    dist = levenshtein(expected, produced)
    span = max(len(expected), len(produced))
    similarity = 0.0 if not produced else max(1.0 - dist / span, 0.0)
    solved = 1.0 if produced == expected else 0.0
    summary = detail or "edit distance %d over %d normalized chars" % (dist, span)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "levenshtein_similarity", "score": round(similarity, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
