#!/usr/bin/env python3
"""Suite grader for the spider-* (Spider 1.0 text-to-SQL) suites — skill-eval contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/query.sql — a single SQLite SELECT that
answers the question. Per task, the reference query + db handle live at
fixtures/<task-id>/gold.json (a grader file: never a declared input, so the harness
never provisions it into the agent's cell). The database itself is shared across the
suite at databases/<db_id>.sqlite (one copy per db, not per task) — opened READ-ONLY,
so a predicted write/DDL statement fails cleanly instead of mutating the fixture.

This file is self-contained. The source of truth is skill-building/run-eval.py;
build-suites.py copies it into every suite dir.

Grading — execution accuracy with a continuous denotation-overlap gradient. Both the
gold and the predicted query are executed against the same database; results are
compared as ROWS, each row canonicalised to the sorted multiset of its cell values so
column ORDER never matters (Spider's SELECT-order-insensitive convention) and cell
types are normalised (3 vs 3.0, whitespace-trimmed strings, NULL sentinel):

    execution_f1   row-multiset F1 between predicted and gold results (order-insensitive)
                   — continuous partial credit: a query that recovers most of the
                   correct rows scores proportionally, so the loop has a gradient even
                   on queries it doesn't nail. Single-row (aggregate) answers are
                   effectively 0/1; multi-row (list) answers score smoothly.
    solved         1.0 iff the result set exactly matches gold — as an ordered list when
                   the gold query is sorted (has ORDER BY), else as a multiset. This is
                   Spider execution accuracy (EX) on the shipped database.

Each predicted query runs under a wall-clock watchdog (conn.interrupt from a timer) and
a row cap, so a pathological cross-join can't hang or exhaust the grader. A missing,
empty, non-executable, timed-out, or over-large deliverable scores 0 on both tests
(reason in detail) rather than raising. A missing database, or a gold query that errors
or returns no rows, is an infrastructure failure, not a zero: the grader exits with code
3 and writes no result, so the cell is reported as failed instead of scored.
Deterministic given the pinned database: unordered results are compared as multisets, so
SQLite's row order is irrelevant.
"""

import collections
import json
import os
import pathlib
import sqlite3
import sys
import threading

DELIVERABLE = "query.sql"
QUERY_TIMEOUT_SEC = 15
MAX_ROWS = 100_000


def canon_cell(v):
    """Type-normalise one result cell so equal denotations compare equal."""
    if v is None:
        return "\x00NULL"
    if isinstance(v, bool):
        return str(int(v))
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() else repr(round(v, 6))
    if isinstance(v, bytes):
        return "\x00B:" + v.hex()
    return str(v).strip()


def canon_row(row):
    """A row as the sorted multiset of its cells — invariant to SELECT column order."""
    return tuple(sorted(canon_cell(c) for c in row))


def split_first_statement(text):
    """First non-empty SQL statement, comments removed. Semicolons inside string literals,
    quoted identifiers and comments do not end a statement. Strips markdown fences an agent
    might wrongly wrap the query in. Returns "" when there is nothing but comments."""
    t = text.strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[1] if "\n" in t else ""
        if "```" in t:
            t = t[: t.index("```")]
    out, i, n = [], 0, len(t)
    while i < n:
        ch = t[i]
        if t.startswith("--", i):
            end = t.find("\n", i)
            i = n if end < 0 else end  # keep the newline as the separator
        elif t.startswith("/*", i):
            end = t.find("*/", i + 2)
            i = n if end < 0 else end + 2
            out.append(" ")
        elif ch in "'\"`[":
            end = t.find("]" if ch == "[" else ch, i + 1)
            end = n if end < 0 else end + 1
            out.append(t[i:end])
            i = end
        elif ch == ";":
            if "".join(out).strip():
                break
            out, i = [], i + 1
        else:
            out.append(ch)
            i += 1
    return "".join(out).strip()


def run_query(conn, sql, timeout_s=QUERY_TIMEOUT_SEC):
    """Execute one query under a watchdog + row cap. Returns (rows, error_str)."""
    cur = conn.cursor()
    timer = threading.Timer(timeout_s, conn.interrupt)
    timer.start()
    try:
        cur.execute(sql)
        rows = []
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            rows.extend(batch)
            if len(rows) > MAX_ROWS:
                return None, f"result exceeds {MAX_ROWS}-row cap"
        return rows, None
    except Exception as e:  # OperationalError (bad SQL / interrupt / readonly write), etc.
        return None, f"{type(e).__name__}: {str(e).splitlines()[0][:200]}" if str(e) else type(e).__name__
    finally:
        timer.cancel()


def compare(gold_rows, pred_rows, order_matters):
    """(execution_f1, solved) from two result sets."""
    g = [canon_row(r) for r in gold_rows]
    p = [canon_row(r) for r in pred_rows]
    if order_matters:
        solved = g == p
    else:
        solved = collections.Counter(g) == collections.Counter(p)

    gc, pc = collections.Counter(g), collections.Counter(p)
    if not pc:
        f1 = 0.0
    else:
        overlap = sum((gc & pc).values())
        prec = overlap / sum(pc.values())
        rec = overlap / sum(gc.values())
        f1 = 0.0 if prec + rec == 0 else 2 * prec * rec / (prec + rec)
    return f1, (1.0 if solved else 0.0)


class BrokenFixture(Exception):
    """The answer key or database is unusable — nothing about the deliverable was measured."""


def grade(db_path, gold_sql, pred_text, order_matters):
    """Return (execution_f1, solved, summary). Never raises for a bad deliverable; raises
    BrokenFixture when the gold side cannot be evaluated."""
    if not os.path.isfile(db_path):
        raise BrokenFixture("database %s missing" % db_path)
    uri = pathlib.Path(db_path).resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=5)
    conn.text_factory = lambda b: b.decode("utf-8", "replace")
    try:
        gold_rows, gold_err = run_query(conn, gold_sql)
        if gold_err is not None:
            raise BrokenFixture("gold query failed to execute (%s) — DB/gold drift" % gold_err)
        if not gold_rows:
            raise BrokenFixture("gold query returns no rows — any empty result would match it")
        pred_sql = split_first_statement(pred_text)
        if not pred_sql:
            return 0.0, 0.0, "no SQL statement in deliverable"
        pred_rows, pred_err = run_query(conn, pred_sql)
    finally:
        conn.close()
    if pred_err is not None:
        return 0.0, 0.0, f"predicted query error: {pred_err}"
    f1, solved = compare(gold_rows, pred_rows, order_matters)
    summary = "exec_f1=%.3f, %d pred rows vs %d gold rows%s" % (
        f1, len(pred_rows), len(gold_rows), " (order-sensitive)" if order_matters else "")
    return f1, solved, summary


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "fixtures", task_id, "gold.json"), encoding="utf-8") as f:
        gold = json.load(f)
    db_path = os.path.join(here, "databases", gold["db_id"] + ".sqlite")

    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    pred_text, problem = "", None
    try:
        with open(deliverable, encoding="utf-8-sig", errors="replace") as f:
            pred_text = f.read()
    except FileNotFoundError:
        problem = "output/%s not found" % DELIVERABLE
    except OSError as e:
        problem = "output/%s is not readable: %s" % (DELIVERABLE, type(e).__name__)
    f1, solved, summary = grade(db_path, gold["gold_sql"], pred_text, gold["order_matters"])
    summary = problem or summary

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "execution_f1", "score": round(f1, 6),
             "description": "Row-multiset F1 between the predicted query's result and the "
                            "reference query's result on the database (columns compared "
                            "order-independently, cell types normalised). Continuous "
                            "partial credit.",
             "detail": summary},
            {"name": "solved", "score": solved,
             "description": "Spider execution accuracy: 1.0 iff the predicted result set "
                            "exactly matches the reference (ordered when the reference is "
                            "sorted, else as a multiset).",
             "detail": summary},
        ],
    }
    out_dir = os.path.dirname(os.path.abspath(result_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # a bad deliverable is scored in main(); only the grader's own side escapes
        print("grader infrastructure error: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        sys.exit(3)
