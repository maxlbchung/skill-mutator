#!/usr/bin/env python3
# SpreadsheetBench grader — compare a delivered workbook against the hidden golden workbook
# at the recorded answer positions. Source of truth lives in skill-building/run-eval.py and
# is copied into each suite by build-suites.py.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the answer key is fixtures/<task-id>/{gold.json,golden.xlsx},
# the workbook the solver started from is fixtures/<task-id>/input.xlsx, and the
# deliverable is <cell-cwd>/output/output.xlsx. gold.json carries the canonical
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
#   cell_accuracy = max(0, (cells fixed - cells broken) / cells to change)   (the gradient)
#       over the answer range: a cell needs changing when the golden value differs from the
#       input's, is fixed when the deliverable then matches golden, and is broken when it was
#       already right and no longer matches. Handing back the input scores 0. (Until 2026-12
#       this was matching / total cells, which paid the untouched input 0.29 on average and
#       up to 0.94, because answer ranges mostly cover cells that do not change.)
#   solved        = 1.0 iff every answer cell matches
# A missing sheet fails all its segment's cells; a missing/corrupt deliverable scores 0 on
# both tests. An unreadable gold.json, golden.xlsx or input.xlsx is
# an infrastructure failure, not a zero (so is a missing openpyxl): the grader exits with code
# 3 and writes no result.
# Deterministic.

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


def load(path):
    import openpyxl
    return openpyxl.load_workbook(path, data_only=True)


def _matcher(gold, wb, sheet):
    """(row, col) -> does wb hold the golden value there? Never, when wb lacks the sheet."""
    want = gold[sheet]
    have = wb[sheet] if sheet in wb.sheetnames else None
    if not hasattr(have, "cell"):  # absent, or a chart sheet
        return lambda row, col: False
    return lambda row, col: compare_cell_value(want.cell(row=row, column=col).value,
                                               have.cell(row=row, column=col).value)


def count_cells(gold, given, out, segments):
    """Tally the answer cells of three loaded workbooks (golden, input, deliverable) as
    {total, matched, to_change, fixed, broken}, plus a detail string."""
    n = dict.fromkeys(["total", "matched", "to_change", "fixed", "broken"], 0)
    parts = []
    for seg in segments:
        min_col, min_row, max_col, max_row = seg["bounds"]
        was_right, is_right = (_matcher(gold, wb, seg["sheet"]) for wb in (given, out))
        size = ok = 0
        for row in range(min_row, max_row + 1):
            for col in range(min_col, max_col + 1):
                match = is_right(row, col)
                size += 1
                ok += match
                if was_right(row, col):
                    n["broken"] += not match
                else:
                    n["to_change"] += 1
                    n["fixed"] += match
        n["total"] += size
        n["matched"] += ok
        parts.append("%s!%s: %s%d/%d" % (seg["sheet"], seg["range"],
                                         "" if seg["sheet"] in out.sheetnames else "sheet missing, ", ok, size))
    return n, "; ".join(parts)


def grade(fixture_dir, output_path):
    """(cell_accuracy, solved, summary). Raises on a broken fixture, never on a bad
    deliverable."""
    with open(os.path.join(fixture_dir, "gold.json"), encoding="utf-8") as f:
        segments = json.load(f)["segments"]
    assert segments, "gold.json has no answer segments"
    gold, given = (load(os.path.join(fixture_dir, n)) for n in ("golden.xlsx", "input.xlsx"))
    count_cells(gold, given, given, segments)  # raises here, not below, on a broken fixture
    if not os.path.exists(output_path):
        return 0.0, 0.0, "output/%s not found" % DELIVERABLE
    try:
        n, detail = count_cells(gold, given, load(output_path), segments)
    except Exception as e:
        return 0.0, 0.0, "output/%s unreadable: %s: %s" % (DELIVERABLE, type(e).__name__, e)
    if not n["to_change"]:
        raise ValueError("the input workbook already holds the answer")
    accuracy = max(0.0, (n["fixed"] - n["broken"]) / n["to_change"])
    summary = ("%(fixed)d of %(to_change)d cells to change are right, %(broken)d already-right cells "
               "broken; %(matched)d/%(total)d answer cells match" % n)
    return accuracy, float(n["matched"] == n["total"]), summary + " — " + detail


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    accuracy, solved, summary = grade(os.path.join("fixtures", task_id),
                                      os.path.join(cell_cwd, "output", DELIVERABLE))
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "cell_accuracy", "score": round(accuracy, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # a bad deliverable is scored in main(); only the grader's own side escapes
        print("grader infrastructure error: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        sys.exit(3)
