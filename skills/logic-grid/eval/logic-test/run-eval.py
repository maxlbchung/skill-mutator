#!/usr/bin/env python3
# Suite grader (skill-eval suite runner contract). Invoked by the eval runner as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot, so the canonical answer is read at fixtures/<task-id>/solution.json.
#
# Scoring against the machine-verified unique solution:
#   cell_accuracy = correctly placed (category, value) assignments / total assignments
#                   (continuous partial credit — the merge loop needs a gradient)
#   solved        = 1.0 iff every assignment is correct, else 0.0
# Deterministic: exact comparison after lowercase/strip normalization; malformed or missing
# output scores 0 instead of crashing.
#
# Kept in sync with ../logic-train/run-eval.py (suites are snapshotted independently).

import json
import os
import sys


def norm(x):
    return str(x).strip().lower()


def to_pairs(doc):
    """Flatten {"houses":[{"position":1,"cat":"val",...},...]} to {(cat, val): position}.

    Returns (pairs, error). Defensive: any unexpected shape yields an error string."""
    if not isinstance(doc, dict) or not isinstance(doc.get("houses"), list):
        return None, 'expected {"houses": [...]}'
    pairs = {}
    for house in doc["houses"]:
        if not isinstance(house, dict) or "position" not in house:
            return None, "each house must be an object with a position"
        try:
            position = int(house["position"])
        except (TypeError, ValueError):
            return None, "position must be an integer"
        for key, value in house.items():
            if norm(key) == "position":
                continue
            pairs[(norm(key), norm(value))] = position
    return pairs, None


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "solution.json"), encoding="utf-8") as f:
        expected, err = to_pairs(json.load(f))
    assert err is None, f"canonical solution invalid: {err}"

    produced, detail = {}, None
    deliverable = os.path.join(cell_cwd, "output", "solution.json")
    if not os.path.exists(deliverable):
        detail = "output/solution.json not found"
    else:
        try:
            with open(deliverable, encoding="utf-8") as f:
                produced, err = to_pairs(json.load(f))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            detail = f"output/solution.json is not valid JSON: {e}"
            produced = {}
        else:
            if err is not None:
                detail = f"malformed solution: {err}"
                produced = {}

    correct = sum(1 for k, pos in expected.items() if produced.get(k) == pos)
    total = len(expected)
    accuracy = correct / total if total else 0.0
    solved = 1.0 if correct == total else 0.0

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "cell_accuracy", "score": round(accuracy, 6),
             "detail": detail or "%d/%d assignments correctly placed" % (correct, total)},
            {"name": "solved", "score": solved,
             "detail": detail or ("fully solved" if solved else "%d/%d — not fully solved" % (correct, total))},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
