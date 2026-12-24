#!/usr/bin/env python3
# GRADER TEMPLATE: compare a delivered JSON document against a canonical answer key.
# Copied into a suite as run-eval.py by suitegen scaffold; edit the constants for your suite.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the answer key is fixtures/<task-id>/expected.json and the
# deliverable is <cell-cwd>/output/<DELIVERABLE>. Both are flattened to leaf paths
# (dict keys + list indices) and compared leaf-by-leaf after scalar normalization
# (strings lowercased/stripped). Scoring:
#   leaf_accuracy = matching expected leaves / total expected leaves   (the gradient)
#   solved        = 1.0 iff every expected leaf matches
# Extra leaves in the deliverable are ignored — tighten if your task forbids them.
# Deterministic; malformed, missing or undecodable output (or a directory in its place) scores 0
# under the same two test names instead of raising. Exit code 3 with NO result means the SUITE is
# at fault (answer key missing or broken): retried by the harness, never scored.

import json
import os
import sys

DELIVERABLE = "answer.json"


def norm(x):
    return x.strip().lower() if isinstance(x, str) else x


def leaves(obj, prefix=()):
    if isinstance(obj, dict):
        for k in obj:
            yield from leaves(obj[k], prefix + (str(norm(k)),))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from leaves(v, prefix + (str(i),))
    else:
        yield prefix, norm(obj)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    key = os.path.join("fixtures", task_id, "expected.json")
    try:
        with open(key, encoding="utf-8") as f:
            expected = dict(leaves(json.load(f)))
        assert expected, "no leaves"
    except (OSError, ValueError, AssertionError) as e:
        print("INFRA: answer key %s is missing or broken: %r" % (key, e), file=sys.stderr)
        sys.exit(3)

    produced, detail = {}, None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.isfile(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        try:
            with open(deliverable, encoding="utf-8-sig") as f:  # tolerate a BOM
                produced = dict(leaves(json.load(f)))
        except (ValueError, RecursionError) as e:  # bad JSON, bad UTF-8, absurd nesting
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
