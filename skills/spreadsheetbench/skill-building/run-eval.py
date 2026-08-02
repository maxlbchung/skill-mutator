#!/usr/bin/env python3
# SpreadsheetBench grader — compare a delivered workbook against the hidden golden workbook
# at the recorded answer positions. Source of truth lives in skill-building/run-eval.py and
# is copied into each suite by build-suites.py.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the answer key is fixtures/<task-id>/{gold.json,golden.xlsx}
# and the deliverable is <cell-cwd>/output/output.xlsx. gold.json carries the canonical
# answer segments: [{"sheet": <name>, "range": "A3:D32", "bounds": [min_col, min_row,
# max_col, max_row]}, ...] — parsed and clamped at build time so grading never re-parses
# the benchmark's messy answer_position strings.
#
# Both workbooks are read with openpyxl data_only=True — CACHED values only, no formula
# recalculation (no Excel/LibreOffice dependency; the build guarantees every golden answer
# cell has a cached value). A deliverable cell holding a formula string with no cached
# value reads as None and will not match. Per-cell comparison mirrors the official
# SpreadsheetBench evaluation.py (transform_value / compare_cell_value): numbers rounded
# to 2 decimals, datetimes to Excel serial rounded to 0 decimals, times stripped of
# microseconds, strings coerced to float when possible, ""/None equivalent, and a strict
# type check after normalization. Scoring:
#   cell_accuracy = matching answer cells / total answer cells   (the gradient)
#   solved        = 1.0 iff every answer cell matches
# A missing sheet fails all its segment's cells; a missing/corrupt deliverable scores 0.
# Deterministic; never raises on bad output.

import datetime
import json
import os
import sys

DELIVERABLE = "output.xlsx"
_EXCEL_EPOCH = datetime.datetime(1899, 12, 30)


def _datetime_to_serial(v):
    if not isinstance(v, datetime.datetime):
        v = datetime.datetime(v.year, v.month, v.day)
    return (v - _EXCEL_EPOCH).total_seconds() / 86400.0


def transform_value(v):
    """Mirror of official transform_value: normalize before comparison."""
    if isinstance(v, (int, float)):  # bool included, as in the official code
        v = round(float(v), 2)
    elif isinstance(v, datetime.time):
        v = str(v)[:-3]
    elif isinstance(v, (datetime.datetime, datetime.date)):
        v = round(_datetime_to_serial(v), 0)
    elif isinstance(v, str):
        try:
            v = round(float(v), 2)
        except ValueError:
            pass
    return v


def compare_cell_value(v1, v2):
    """Mirror of official compare_cell_value (""/None equivalence, strict type check)."""
    v1 = transform_value(v1)
    v2 = transform_value(v2)
    if (v1 == "" and v2 is None) or (v1 is None and v2 == ""):
        return True
    if (v1 == "" and v2 == "") or (v1 is None and v2 is None):
        return True
    if type(v1) != type(v2):  # noqa: E721  (deliberate: official uses exact type equality)
        return False
    return v1 == v2


def grade(golden_path, output_path, segments):
    """Compare output workbook to golden at the canonical segments.
    Returns (matched, total, detail). Never raises on a bad deliverable."""
    import openpyxl

    total = sum((s["bounds"][3] - s["bounds"][1] + 1) * (s["bounds"][2] - s["bounds"][0] + 1)
                for s in segments)
    if not os.path.exists(output_path):
        return 0, total, "output/%s not found" % DELIVERABLE
    try:
        wb_gold = openpyxl.load_workbook(golden_path, data_only=True)
    except Exception as e:
        return 0, total, "answer key unreadable: %s" % e
    try:
        wb_out = openpyxl.load_workbook(output_path, data_only=True)
    except Exception as e:
        return 0, total, "output/%s unreadable: %s" % (DELIVERABLE, e)

    matched, parts = 0, []
    for seg in segments:
        min_col, min_row, max_col, max_row = seg["bounds"]
        n = (max_row - min_row + 1) * (max_col - min_col + 1)
        ws_gold = wb_gold[seg["sheet"]]
        if seg["sheet"] not in wb_out.sheetnames:
            parts.append("%s!%s: sheet missing (0/%d)" % (seg["sheet"], seg["range"], n))
            continue
        ws_out = wb_out[seg["sheet"]]
        seg_ok = 0
        for row in range(min_row, max_row + 1):
            for col in range(min_col, max_col + 1):
                if compare_cell_value(ws_gold.cell(row=row, column=col).value,
                                      ws_out.cell(row=row, column=col).value):
                    seg_ok += 1
        matched += seg_ok
        parts.append("%s!%s: %d/%d" % (seg["sheet"], seg["range"], seg_ok, n))
    return matched, total, "; ".join(parts)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    fdir = os.path.join("fixtures", task_id)
    with open(os.path.join(fdir, "gold.json"), encoding="utf-8") as f:
        gold = json.load(f)
    segments = gold["segments"]
    assert segments, "gold.json has no answer segments"

    matched, total, detail = grade(
        os.path.join(fdir, "golden.xlsx"),
        os.path.join(cell_cwd, "output", DELIVERABLE),
        segments,
    )
    solved = 1.0 if matched == total else 0.0
    summary = "%d/%d answer cells matched — %s" % (matched, total, detail)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "cell_accuracy", "score": round(matched / total, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
