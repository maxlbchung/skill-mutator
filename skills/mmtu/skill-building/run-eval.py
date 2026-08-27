#!/usr/bin/env python3
# mmtu grader — match-json variant (source of truth: skill-building/run-eval.py, copied
# into every suite by build-suites.py). Compares the delivered JSON object against the
# hidden answer key leaf-by-leaf.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the answer key is fixtures/<task-id>/expected.json and the
# deliverable is <cell-cwd>/output/answer.json. Both are flattened to leaf paths
# (dict keys + list indices) and compared leaf-by-leaf after normalization. Scoring:
#   leaf_accuracy = matching expected leaves / total expected leaves   (the gradient)
#   solved        = 1.0 iff every expected leaf matches
# Extra leaves in the deliverable are ignored.
#
# Normalization (applied identically to key and deliverable — the union of the source
# MMTU evaluators' per-task rules, made uniform so ONE grader scores every task type):
#   - multi-line strings split into non-empty lines, each line one leaf (gives the
#     table-reconstruction tasks per-row partial credit);
#   - strings: "$" removed (MMTU formula rule), cells around "||" separators trimmed,
#     whitespace runs collapsed, lowercased;
#   - numeric-looking values (int, float, or numeric string) compared as floats
#     (MMTU locate/QA rule: "-250" == -250); nan/inf never match.
# Deterministic; malformed or missing output scores 0 instead of raising.

import json
import math
import os
import sys

DELIVERABLE = "answer.json"


def norm(x):
    if isinstance(x, bool):
        return x
    if isinstance(x, (int, float)):
        return float(x) if math.isfinite(float(x)) else repr(x)
    if isinstance(x, str):
        s = x.replace("$", "")
        s = "||".join(" ".join(cell.split()) for cell in s.split("||"))
        s = s.strip().lower()
        try:
            f = float(s)
            if math.isfinite(f):
                return f
        except ValueError:
            pass
        return s
    return x


def leaves(obj, prefix=()):
    if isinstance(obj, dict):
        for k in obj:
            yield from leaves(obj[k], prefix + (str(norm(k)),))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from leaves(v, prefix + (str(i),))
    elif isinstance(obj, str) and "\n" in obj:
        yield from leaves([line for line in obj.split("\n") if line.strip()], prefix)
    else:
        yield prefix, norm(obj)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "expected.json"), encoding="utf-8") as f:
        expected = dict(leaves(json.load(f)))
    assert expected, "answer key has no leaves"

    produced, detail = {}, None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        try:
            with open(deliverable, encoding="utf-8") as f:
                produced = dict(leaves(json.load(f)))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            detail = "output/%s is not valid JSON: %s" % (DELIVERABLE, e)

    correct = sum(1 for k, v in expected.items() if k in produced and produced[k] == v)
    total = len(expected)
    solved = 1.0 if correct == total else 0.0
    summary = detail or "%d/%d expected leaves matched" % (correct, total)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "leaf_accuracy", "score": round(correct / total, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
