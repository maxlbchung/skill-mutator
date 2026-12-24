#!/usr/bin/env python3
"""Suite grader for the csv-* (clean-csv-lite) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/cleaned.csv; the task's dirty input and its
HELD-OUT answer key live together in fixtures/<task-id>/ (original.csv + truth.csv +
manifest.json). truth.csv / manifest.json are grader files: they are never declared as
task inputs, so the harness never provisions them into the agent's cell.

This file is self-contained. The source of truth is skill-building/run-eval.py;
build-suites.py copies it into every suite dir.

Grading. No LLM-as-judge: every number falls out of comparing cells and rows against the
canonical clean truth. Each planted defect is fixed or not; each cell or row that was
already right is left alone or damaged. Per dirt type:

    score = max(0, (planted defects fixed - genuine values damaged) / planted defects)

so the untouched input and an empty file both score 0, the truth scores 1, and damage
costs exactly what a missed defect costs. (Until 2026-12 precision and recall were
separate tests: doing nothing earned a perfect precision, and the untouched input
averaged 0.61.)

Emitted tests (always these 6):
    dedup      surplus copies of a row removed; damage = a genuine row lost, a row invented
               or added
    nulls      placeholders and impossible values blanked; damage = any other changed cell
               in a numeric or identifier column
    encoding   category cells repaired; damage = a genuine category cell changed to another
               value or left out of step with its group
    numeral    spelled-out numbers recovered
    format     currency / thousands / percent formatting stripped, sign kept
    solved     1.0 iff the five scores are all perfect and the columns are unchanged

Encoding is form-agnostic but not value-agnostic: a cell must match the spelling the file
uses most for that category, carry no stray whitespace, AND be that category's name up to
case, so any consistent casing passes while merging two categories or relabelling them
does not.
Numbers compare numerically (170 == 170.0). When several rows survive under one key, all
of them have to be right.

A missing, unreadable or malformed deliverable scores 0 on all six tests. UTF-8 (with or
without BOM) is expected; other bytes are read as cp1252, so one stray Windows byte costs
the cell it is in, not the file. A broken fixture is an infrastructure failure, not a
zero: the grader exits with code 3 and writes no result. Deterministic.
"""

import csv
import io
import json
import os
import sys
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
DELIVERABLE = "cleaned.csv"
DIRT_TYPES = ("dedup", "nulls", "encoding", "numeral", "format")
MISSING_TOKENS = {"", "nan", "na", "n/a", "null", "none"}
DESCRIPTIONS = {
    "dedup": "Surplus copies of duplicated rows removed, minus genuine rows lost or rows added.",
    "nulls": "Placeholders and impossible values blanked, minus genuine numeric or identifier "
             "cells changed.",
    "encoding": "Category cells repaired to one consistent spelling, minus genuine category "
                "cells changed.",
    "numeral": "Numbers written as words recovered as digits.",
    "format": "Currency, thousands and percent formatting stripped, keeping the value and sign.",
    "solved": "All-or-nothing: every dirt type perfect and the columns unchanged.",
}


# ─── reading ─────────────────────────────────────────────────────────────────

def load_rows(path):
    """(header, rows). Every cell is a string: short rows are padded, extra cells dropped."""
    with open(path, "rb") as f:
        raw = f.read()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    reader = csv.DictReader(io.StringIO(text, newline=""), restval="")
    rows = [{k: v or "" for k, v in row.items() if k is not None} for row in reader]
    return list(reader.fieldnames or []), rows


# ─── comparing ───────────────────────────────────────────────────────────────

def is_missing(v):
    return v.strip().lower() in MISSING_TOKENS


def num_equal(a, b):
    """Numeric-aware equality so '170' == '170.0'; falls back to string."""
    try:
        return float(a) == float(b)
    except ValueError:
        return a.strip() == b.strip()


def fold(s):
    """A category name up to case and whitespace (incl. non-breaking)."""
    return " ".join(s.split()).casefold()


def score(original_path, truth_path, manifest_path, output_path):
    """{dirt type: {"score", "fixed", "planted", "damaged"}} plus "columns_kept"."""
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    key = manifest["key_column"]
    text_cols, num_cols = manifest["text_cols"], manifest["num_cols"]
    columns, original = load_rows(original_path)
    _, truth_rows = load_rows(truth_path)
    header, agent_rows = load_rows(output_path)

    truth = {r[key]: r for r in truth_rows}
    agent = defaultdict(list)
    for r in agent_rows:
        agent[r.get(key, "")].append(r)
    planted = {(d["ref"], d["column"]): d for d in manifest["defects"]}

    # the spelling the file settled on for each category
    spellings = defaultdict(Counter)
    for ref, t in truth.items():
        for r in agent.get(ref, []):
            for c in text_cols:
                spellings[c, t[c]][r.get(c, "")] += 1
    settled = {k: max(sorted(n), key=n.get) for k, n in spellings.items()}

    def right(col, v, want, dirty=None):
        """Is v an acceptable value for a cell whose true value is want?"""
        if col in text_cols:
            return v == settled[col, want] == " ".join(v.split()) and fold(v) == fold(want)
        if col not in num_cols:
            return v.strip() == want.strip()
        if not is_missing(want):
            return num_equal(v, want)
        # a blank, or a null spelling that is not simply the planted placeholder left as is
        return is_missing(v) and (dirty is None or not v.strip() or v.strip().lower() != dirty.strip().lower())

    want, fixed, damaged = Counter(), Counter(), Counter()
    for ref, t in truth.items():
        rows = agent.get(ref)
        for col, true_value in t.items():
            if col == key:
                continue
            d = planted.get((ref, col))
            if d:
                want[d["type"]] += 1
            if not rows:
                continue  # a lost row is counted once, under dedup
            ok = all(right(col, r.get(col, ""), true_value, d and d["original"]) for r in rows)
            if d:
                fixed[d["type"]] += ok
            elif not ok:
                damaged["encoding" if col in text_cols else "nulls"] += 1

    before, after = Counter(r[key] for r in original), Counter(r.get(key, "") for r in agent_rows)
    for ref in {**before, **after}:
        surplus = before[ref] - (ref in truth)
        removed = before[ref] - after[ref]
        want["dedup"] += surplus
        fixed["dedup"] += max(0, min(removed, surplus))
        damaged["dedup"] += max(0, removed - surplus) + max(0, -removed)

    out = {t: {"score": max(0.0, (fixed[t] - damaged[t]) / want[t]),
               "fixed": fixed[t], "planted": want[t], "damaged": damaged[t]} for t in DIRT_TYPES}
    out["columns_kept"] = sorted(header) == sorted(columns)
    return out


def grade(fixture_dir, output_path):
    """The 6 test results for one deliverable. A broken fixture raises; a bad deliverable
    never does."""
    paths = [os.path.join(fixture_dir, n) for n in ("original.csv", "truth.csv", "manifest.json")]
    score(*paths, paths[1])  # the answer key grades itself, or this raises
    try:
        s, problem = score(*paths, output_path), None
    except FileNotFoundError:
        problem = f"output/{DELIVERABLE} not found"
    except Exception as e:
        problem = f"output/{DELIVERABLE} is not a readable CSV: {type(e).__name__}: {e}"
    tests = []
    for t in DIRT_TYPES:
        value = 0.0 if problem else s[t]["score"]
        detail = problem or "%(fixed)d of %(planted)d defects fixed, %(damaged)d genuine values damaged" % s[t]
        tests.append((t, value, detail))
    imperfect = [t for t, v, _ in tests if v != 1.0]
    if not problem and not s["columns_kept"]:
        imperfect.append("columns changed")
    tests.append(("solved", 0.0 if imperfect else 1.0,
                  problem or ("imperfect: " + ", ".join(imperfect) if imperfect else "fully clean")))
    return [{"name": n, "score": v, "description": DESCRIPTIONS[n], "detail": d} for n, v, d in tests]


# ─── runner entry point ──────────────────────────────────────────────────────

def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]
    tests = grade(os.path.join(HERE, "fixtures", task_id), os.path.join(cell_cwd, "output", DELIVERABLE))
    os.makedirs(os.path.dirname(os.path.abspath(result_path)), exist_ok=True)
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": 1, "tests": tests}, f, indent=2)
    print(f"wrote {len(tests)} test scores for task {task_id} to {result_path}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # a bad deliverable is scored in main(); only the grader's own side escapes
        print("grader infrastructure error: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        sys.exit(3)
