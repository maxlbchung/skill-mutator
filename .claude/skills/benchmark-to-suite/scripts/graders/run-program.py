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
# line, drop trailing blank lines) — so never deal a problem that accepts a tolerance or more
# than one answer. A bad deliverable (missing, a directory, unparsable, crashing, slow, flooding
# stdout) always writes a result scoring 0 under the same two test names. Exit code 3 with NO
# result means the SUITE is at fault (answer key missing or broken, Python cannot be started):
# the harness retries it and never counts it against the skill.

import json
import os
import subprocess
import sys
import tempfile
import time

SOLUTION = "solution.py"
TIMEOUT_SEC = 12
MAX_OUTPUT = 50_000_000  # bytes of stdout or stderr; past it the program is killed


def infra(why):
    print("INFRA: " + why, file=sys.stderr)
    sys.exit(3)


def normalize(text):
    lines = [ln.rstrip() for ln in text.replace("\r\n", "\n").split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines)


def run_capped(cmd, cwd, stdin, timeout=TIMEOUT_SEC):
    """Run cmd with its output going to files, killing it past the time or output limit.
    Returns (returncode, stdout, stderr, note); note is None unless it was killed. Files, never
    pipes: a pipe is drained into the grader's memory without bound, and on Windows writing a
    large stdin into one blocks before any timeout is armed."""
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONHASHSEED="0")
        try:
            p = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=stdin, stdout=out, stderr=err)
        except OSError as e:
            infra("cannot start %s: %s" % (cmd[0], e))
        size = lambda: max(os.fstat(out.fileno()).st_size, os.fstat(err.fileno()).st_size)
        deadline, note = time.monotonic() + timeout, None
        while note is None:
            try:
                p.wait(0.05)
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() > deadline:
                    note = "timeout (%ds)" % timeout
                elif size() > MAX_OUTPUT:
                    note = "output limit (%d MB)" % (MAX_OUTPUT // 10**6)
        if note:
            p.kill()
            p.wait()
        elif size() > MAX_OUTPUT:
            note = "output limit (%d MB)" % (MAX_OUTPUT // 10**6)
        out.seek(0)
        err.seek(0)
        return (p.returncode, out.read(MAX_OUTPUT).decode("utf-8", "replace"),
                err.read(2000).decode("utf-8", "replace"), note)


def run_one(solution, test):
    # Each test gets its own throwaway cwd: the suite dir (the grader's cwd) holds the answer
    # keys, and a file written there would change the suite's content hash.
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, \
            tempfile.TemporaryFile() as fin:
        fin.write(test["input"].encode("utf-8"))
        fin.seek(0)
        code, out, err, note = run_capped([sys.executable, solution], tmp, fin)
    if note:
        return False, note
    if code != 0:
        return False, "exit %s: %s" % (code, err[-200:].strip())
    if normalize(out) == normalize(test["output"]):
        return True, "ok"
    return False, "wrong answer"


def load_tests(task_id):
    path = os.path.join("fixtures", task_id, "tests.json")
    try:
        with open(path, encoding="utf-8") as f:
            tests = json.load(f)["tests"]
        assert tests and all(isinstance(t[k], str) for t in tests for k in ("input", "output"))
        return tests
    except (OSError, ValueError, KeyError, TypeError, AssertionError) as e:
        infra("answer key %s is missing or broken: %r" % (path, e))


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]
    tests = load_tests(task_id)

    solution = os.path.abspath(os.path.join(cell_cwd, "output", SOLUTION))
    detail, passed, first_fail = None, 0, None
    if not os.path.isfile(solution):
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
