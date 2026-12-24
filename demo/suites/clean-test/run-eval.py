#!/usr/bin/env python3
# Suite grader (skill-eval suite runner contract). Invoked by the eval runner as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the eval/ snapshot, so the input fixture is read at fixtures/<task-id>/original.csv.
#
# Scoring is MULTI-DIMENSIONAL: instead of a single pass/fail (or just one precision/recall pair) we
# emit one test PER data-quality dimension, so the optimizer gets a rich gradient and the dashboard
# per-test grid shows exactly where a skill version wins or loses. Every score is continuous [0,1]
# partial credit (the cell's eval score is the mean of these tests). Dimensions:
#   structural   output_exists        : the deliverable file was written, with rows in it
#                columns_consistent   : produced rows all have the canonical column count (valid CSV)
#                header_correct        : the header row survived normalization correctly
#   accuracy     row_precision         : matched / produced  (penalizes leftover messy/dup/blank rows)
#                row_recall            : matched / expected   (penalizes missing rows)
#   per-rule     whitespace_clean      : trim    — cells with no surrounding whitespace (precision)
#                case_lower            : lower   — text cells lowercased (precision)
#                blank_rows_precision  : dropblank — produced rows that are non-blank   (precision)
#                blank_rows_recall     : dropblank — blank/empty ("null") rows removed  (recall)
#                unique_rows           : dedupe  — produced rows that are unique (precision)
# The canonical expected output is normalize(original, RULES) with RULES = trim -> lower -> dropblank
# -> dedupe (kept in sync with fakes/fake-claude + fake-mutator).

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


def is_blank(row):
    return all(c.strip() == "" for c in row)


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
    exists = os.path.isfile(deliverable)
    produced = []
    if exists:
        try:
            with open(deliverable, encoding="utf-8-sig") as f:  # tolerate a BOM
                produced = parse_rows(f.read())
        except UnicodeDecodeError:
            pass
        exists = bool(produced)  # an empty or undecodable file is no deliverable

    np_ = len(produced)

    # ---- overall row accuracy (the headline) ----
    matched = overlap(produced, expected)
    row_precision = matched / np_ if np_ else 0.0
    row_recall = matched / len(expected) if expected else 0.0

    # ---- structural / file checks ----
    output_exists = 1.0 if exists else 0.0
    exp_cols = max((len(r) for r in expected), default=0)
    ok_cols = sum(1 for r in produced if len(r) == exp_cols)
    columns_consistent = ok_cols / np_ if np_ else 0.0
    header_correct = 1.0 if (produced and expected and produced[0] == expected[0]) else 0.0

    # ---- per-cell transform quality (trim / lower) ----
    all_cells = [c for r in produced for c in r]
    ws_ok = sum(1 for c in all_cells if c == c.strip())
    whitespace_clean = ws_ok / len(all_cells) if all_cells else 0.0
    alpha_cells = [c for c in all_cells if any(ch.isalpha() for ch in c)]
    case_lower = (sum(1 for c in alpha_cells if c == c.lower()) / len(alpha_cells)) if alpha_cells else (1.0 if np_ else 0.0)

    # ---- null / blank-row handling (precision + recall) ----
    produced_blank = sum(1 for r in produced if is_blank(r))
    orig_blank = sum(1 for r in original if is_blank(r))
    blank_rows_precision = (np_ - produced_blank) / np_ if np_ else 0.0
    blank_removed = orig_blank - min(produced_blank, orig_blank)
    blank_rows_recall = 0.0 if not np_ else (blank_removed / orig_blank) if orig_blank else 1.0

    # ---- duplicate-row removal (dedupe) ----
    distinct = len(multiset(produced))
    unique_rows = distinct / np_ if np_ else 0.0

    tests = [
        {"name": "output_exists", "score": output_exists,
         "detail": "output/cleaned.csv written" if exists else "output/cleaned.csv missing, empty or not UTF-8"},
        {"name": "columns_consistent", "score": round(columns_consistent, 6),
         "detail": "%d/%d rows have %d columns" % (ok_cols, np_, exp_cols)},
        {"name": "header_correct", "score": header_correct,
         "detail": "header row matches canonical" if header_correct else "header missing/incorrect"},
        {"name": "row_precision", "score": round(row_precision, 6),
         "detail": "%d/%d produced rows correctly normalized" % (matched, np_)},
        {"name": "row_recall", "score": round(row_recall, 6),
         "detail": "%d/%d expected rows present" % (matched, len(expected))},
        {"name": "whitespace_clean", "score": round(whitespace_clean, 6),
         "detail": "%d/%d cells free of surrounding whitespace" % (ws_ok, len(all_cells))},
        {"name": "case_lower", "score": round(case_lower, 6),
         "detail": "%d/%d text cells lowercased" % (sum(1 for c in alpha_cells if c == c.lower()), len(alpha_cells))},
        {"name": "blank_rows_precision", "score": round(blank_rows_precision, 6),
         "detail": "%d/%d produced rows are non-blank" % (np_ - produced_blank, np_)},
        {"name": "blank_rows_recall", "score": round(blank_rows_recall, 6),
         "detail": "%d/%d blank (null) rows removed" % (blank_removed, orig_blank)},
        {"name": "unique_rows", "score": round(unique_rows, 6),
         "detail": "%d/%d produced rows are unique" % (distinct, np_)},
    ]

    result = {"schemaVersion": 1, "tests": tests}
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
