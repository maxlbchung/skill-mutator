#!/usr/bin/env python3
# Grader for the rkt-* suites: run a delivered Racket function against a hidden check harness.
#
# Suite runner contract (scripts/eval/suite.js + runner.js). Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the hidden harness is fixtures/<task-id>/tests.rkt — the
# upstream check block with `(require rackunit)` stripped and a prelude that shadows
# `check-within` with a counting macro (per-check with-handlers isolation, deep
# tolerance-compare) plus a final `##RESULT## <passed>/<total>` print. The deliverable
# <cell-cwd>/output/solution.rkt (a `#lang racket` module; the #lang line is prepended if
# missing) is concatenated ABOVE the harness so its define is visible, and the combined
# module runs once under a fixed timeout. Scoring:
#   pass_rate = passed/total from the LAST ##RESULT## marker (continuous partial credit;
#               each check is handler-isolated, so one crashing check cannot zero the rest)
#   solved    = 1.0 iff every check passes
# Missing/non-compiling/timed-out deliverables (no marker printed) score 0 instead of
# raising — an unbound identifier fails the whole module at expand time, which is the
# expected zero for an empty delivery. total falls back to fixtures/<task-id>/meta.json
# "checks" when no marker exists, so the detail line stays honest about the denominator.

import json
import os
import shutil
import subprocess
import sys
import tempfile

SOLUTION = "solution.rkt"
TIMEOUT_SEC = 60
MARKER = "##RESULT##"

_FALLBACK_RACKET = os.path.join(
    os.environ.get("LOCALAPPDATA", ""), "Racket", "racket.exe")


def racket_exe():
    exe = os.environ.get("RACKET_EXE") or shutil.which("racket") or _FALLBACK_RACKET
    if not os.path.exists(exe) and not shutil.which(exe):
        sys.exit("racket not found — install Racket (minimal is enough) or set RACKET_EXE")
    return exe


def run_harness(solution_text, harness_text):
    """Concatenate solution module + harness body, run it, parse the result marker.
    Returns (passed, total_or_None, note)."""
    src = solution_text.rstrip("\n")
    if not src.lstrip().startswith("#lang"):
        src = "#lang racket\n" + src
    fd, path = tempfile.mkstemp(suffix=".rkt")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(src + "\n\n" + harness_text)
        try:
            proc = subprocess.run([racket_exe(), path], capture_output=True, text=True,
                                  timeout=TIMEOUT_SEC, errors="replace")
        except subprocess.TimeoutExpired:
            return 0, None, "timeout (%ds)" % TIMEOUT_SEC
        marks = [ln for ln in proc.stdout.splitlines() if ln.startswith(MARKER)]
        if not marks:
            why = (proc.stderr or proc.stdout or "no output").strip()[:200]
            return 0, None, "harness produced no result marker: %s" % why
        passed, total = (int(x) for x in marks[-1].split()[-1].split("/"))
        return passed, total, "ok"
    finally:
        os.unlink(path)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    fdir = os.path.join("fixtures", task_id)
    with open(os.path.join(fdir, "tests.rkt"), encoding="utf-8") as f:
        harness = f.read()
    with open(os.path.join(fdir, "meta.json"), encoding="utf-8") as f:
        static_total = json.load(f)["checks"]

    solution = os.path.join(cell_cwd, "output", SOLUTION)
    if not os.path.exists(solution):
        passed, total, note = 0, static_total, "output/%s not found" % SOLUTION
    else:
        with open(solution, encoding="utf-8", errors="replace") as f:
            passed, total, note = run_harness(f.read(), harness)
        if total is None:
            total = static_total

    summary = "%d/%d checks passed" % (passed, total) + ("" if note == "ok" else " — " + note)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "pass_rate", "score": round(passed / total, 6), "detail": summary},
            {"name": "solved", "score": 1.0 if passed == total else 0.0, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
