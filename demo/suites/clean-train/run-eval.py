#!/usr/bin/env python3
# Suite grader (skill-eval suite runner contract). Invoked by skill-eval's eval-runner.js as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the eval/ snapshot, so the input fixture is read at fixtures/<task-id>/original.csv.
#
# Scoring: compute the canonical full normalization of the input (all RULES), then measure how close
# the agent's <cell-cwd>/output/cleaned.csv is to it via row-multiset overlap:
#   row_precision = matched / produced   (penalizes leftover messy/duplicate/blank rows)
#   row_recall    = matched / expected   (penalizes missing rows)
# Both in [0,1]; continuous partial credit (the merge loop needs a gradient, not pass/fail).

import sys
import os
import json

RULES = ["trim", "lower", "dropblank", "dedupe"]  # keep in sync with fakes/fake-claude + fake-mutator


def parse_rows(text):
    rows = []
    for line in text.split("\n"):
        line = line.rstrip("\r")
        if line == "":  # truly-empty line = file formatting, not a data row
            continue
        rows.append(line.split(","))
    return rows


def normalize(rows, rules):
    out = rows
    if "trim" in rules:
        out = [[c.strip() for c in r] for r in out]
    if "lower" in rules:
        out = [[c.lower() for c in r] for r in out]
    if "dropblank" in rules:
        out = [r for r in out if any(c != "" for c in r)]
    if "dedupe" in rules:
        seen = set()
        ded = []
        for r in out:
            k = json.dumps(r)
            if k in seen:
                continue
            seen.add(k)
            ded.append(r)
        out = ded
    return out


def multiset(rows):
    m = {}
    for r in rows:
        k = json.dumps(r)
        m[k] = m.get(k, 0) + 1
    return m


def overlap(produced, expected):
    mp, me = multiset(produced), multiset(expected)
    return sum(min(c, me.get(k, 0)) for k, c in mp.items())


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    try:
        with open(os.path.join("fixtures", task_id, "original.csv"), encoding="utf-8") as f:
            original = parse_rows(f.read())
        expected = normalize(original, RULES)
        assert expected, "no rows"
    except (OSError, ValueError, AssertionError) as e:  # the suite's fault: retried, never scored
        print("INFRA: fixture of %s is missing or broken: %r" % (task_id, e), file=sys.stderr)
        sys.exit(3)

    deliverable = os.path.join(cell_cwd, "output", "cleaned.csv")
    produced = []
    if os.path.isfile(deliverable):
        try:
            with open(deliverable, encoding="utf-8-sig") as f:  # tolerate a BOM
                produced = parse_rows(f.read())
        except UnicodeDecodeError:  # no usable CSV was delivered
            pass

    matched = overlap(produced, expected)
    precision = matched / len(produced) if produced else 0.0
    recall = matched / len(expected) if expected else 0.0

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "row_precision", "score": round(precision, 6),
             "detail": "%d/%d produced rows are correctly normalized" % (matched, len(produced))},
            {"name": "row_recall", "score": round(recall, 6),
             "detail": "%d/%d expected rows present" % (matched, len(expected))},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
