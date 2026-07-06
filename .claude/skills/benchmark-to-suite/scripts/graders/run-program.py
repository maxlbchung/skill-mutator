#!/usr/bin/env python3
# GRADER TEMPLATE: run a delivered program against hidden stdin/stdout test cases.
# Copied into a suite as run-eval.py by suitegen scaffold; edit the constants for your suite.
#
# Suite runner contract (scripts/eval/suite.js + runner.js). Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot, so hidden tests are read at fixtures/<task-id>/tests.json:
#   {"tests": [{"input": "...", "output": "..."}, ...]}
# The deliverable is <cell-cwd>/output/<SOLUTION>. Scoring:
#   pass_rate = tests passed / total   (continuous partial credit — the loop needs a gradient)
#   solved    = 1.0 iff every test passes
# Deterministic: fixed timeout, exact compare after whitespace normalization (rstrip each
# line, drop trailing blank lines); missing/crashing solutions score 0 instead of raising.

import json
import os
import subprocess
import sys
import tempfile

SOLUTION = "solution.py"
TIMEOUT_SEC = 12


def normalize(text):
    lines = [ln.rstrip() for ln in text.replace("\r\n", "\n").split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines)


def run_one(solution, test):
    # stdin MUST come from a file, never subprocess.run(input=...): on Windows the input is written
    # to the pipe in the calling thread BEFORE the timeout is armed, so a solution that consumes
    # stdin slower than the pipe fills blocks the grader forever on large test inputs.
    try:
        with tempfile.TemporaryFile() as fin:
            fin.write(test["input"].encode("utf-8"))
            fin.flush()
            fin.seek(0)
            proc = subprocess.run(
                [sys.executable, solution],
                stdin=fin,
                capture_output=True,
                text=True,
                timeout=TIMEOUT_SEC,
            )
    except subprocess.TimeoutExpired:
        return False, "timeout (%ds)" % TIMEOUT_SEC
    except Exception as e:
        return False, "spawn error: %s" % e
    if proc.returncode != 0:
        return False, "exit %s: %s" % (proc.returncode, (proc.stderr or "")[:200].strip())
    if normalize(proc.stdout) == normalize(test["output"]):
        return True, "ok"
    return False, "wrong answer"


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "tests.json"), encoding="utf-8") as f:
        tests = json.load(f)["tests"]
    assert tests, "fixture has no tests"

    solution = os.path.join(cell_cwd, "output", SOLUTION)
    detail, passed, first_fail = None, 0, None
    if not os.path.exists(solution):
        detail = "output/%s not found" % SOLUTION
    else:
        for i, t in enumerate(tests):
            ok, why = run_one(solution, t)
            if ok:
                passed += 1
            elif first_fail is None:
                first_fail = "test %d/%d: %s" % (i + 1, len(tests), why)

    total = len(tests)
    summary = detail or ("%d/%d tests passed" % (passed, total) + (" — first failure: " + first_fail if first_fail else ""))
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
