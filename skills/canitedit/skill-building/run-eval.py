#!/usr/bin/env python3
"""Suite grader for the cie-* (CanItEdit) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/edited.py — the COMPLETE edited module.
The task's hidden tests live at fixtures/<task-id>/tests.py (a grader file: never
declared as a task input, so the harness never provisions it into the agent's cell).

This file is self-contained (grader + runner). The source of truth is
skill-building/run-eval.py; build-suites.py copies it into every suite dir.

Grading — CanItEdit-style concatenation with per-assert partial credit. The upstream
benchmark appends the test block to the edited module and reports pass/fail for the
whole block; that is gradient-free, so instead the tests source is AST-instrumented:
every `assert` statement is wrapped so a failure (AssertionError or any exception
raised while evaluating it) is RECORDED rather than aborting the run, and the
combined program (edited module + instrumented tests) runs once in a subprocess.
Counters are dumped via atexit, so a crash in non-assert setup code still reports
the asserts that ran before it.

SENTINELS: an `assert <constant falsy>` (assert False / assert 0) is not a test — it
is an unreachable-on-correct-code marker inside an expected-exception guard
(`try: f(); assert False, "should raise"; except SomeError: pass` — 21 of the 83
stdlib instances use it). Sentinels are EXCLUDED from the static count; REACHING one
at runtime records a failure (the expected exception did not fire) and execution
continues, which is stricter than the upstream harness when the guard would have
swallowed the AssertionError, and finer-grained when it would have crashed the block.

    executed / passed   dynamic counts (asserts inside loops count per execution;
                        a reached sentinel counts as an executed failure)
    static              non-sentinel Assert nodes (lower bound on a full clean run)
    pass_rate           passed / max(static, executed)   — continuous partial credit
    solved              1.0 iff the process exited cleanly, every executed assert
                        passed, and at least `static` asserts executed

Deterministic: fixed timeout for the whole block; a missing, unparsable, crashing, or
timed-out deliverable scores 0 (with the reason in detail) instead of raising.
"""

import ast
import json
import os
import subprocess
import sys
import tempfile

DELIVERABLE = "edited.py"
TIMEOUT_SEC = 30

PROLOGUE = '''
import atexit as __cie_atexit, json as __cie_json, os as __cie_os
__cie_counts = {"executed": 0, "passed": 0}
def __cie_record(ok):
    __cie_counts["executed"] += 1
    if ok:
        __cie_counts["passed"] += 1
def __cie_dump():
    p = __cie_os.environ.get("CIE_RESULT")
    if p:
        try:
            with open(p, "w") as f:
                __cie_json.dump(__cie_counts, f)
        except OSError:
            pass
__cie_atexit.register(__cie_dump)
'''


def _is_sentinel(node):
    """assert False / assert 0 — an unreachable-on-correct-code marker, not a test."""
    return isinstance(node.test, ast.Constant) and not node.test.value


class _Instrument(ast.NodeTransformer):
    """Wrap every `assert` in try/except: record pass, record fail, keep going.
    Sentinel asserts just record a failure when reached (and don't raise)."""

    def visit_Assert(self, node):
        rec = lambda ok: ast.Expr(ast.Call(
            ast.Name("__cie_record", ast.Load()), [ast.Constant(ok)], []))
        if _is_sentinel(node):
            return ast.copy_location(rec(False), node)
        wrapped = ast.Try(
            body=[node, rec(True)],
            handlers=[ast.ExceptHandler(type=ast.Name("Exception", ast.Load()),
                                        name=None, body=[rec(False)])],
            orelse=[], finalbody=[])
        return ast.copy_location(wrapped, node)


def grade_edited(edited_src, tests_src, timeout=TIMEOUT_SEC):
    """Run edited module + instrumented tests once; return raw counts.

    Returns {static, executed, passed, returncode, timed_out, error} — error is a
    short human string for the first blocking problem, or None."""
    try:
        tree = ast.parse(tests_src)
    except SyntaxError as e:
        return {"static": 0, "executed": 0, "passed": 0, "returncode": None,
                "timed_out": False, "error": f"tests source unparsable: {e}"}
    static = sum(isinstance(n, ast.Assert) and not _is_sentinel(n)
                 for n in ast.walk(tree))
    try:
        ast.parse(edited_src)
    except SyntaxError as e:
        return {"static": static, "executed": 0, "passed": 0, "returncode": None,
                "timed_out": False, "error": f"deliverable is not valid Python: {e}"}

    instrumented = ast.unparse(ast.fix_missing_locations(_Instrument().visit(tree)))
    combined = edited_src + "\n\n" + PROLOGUE + "\n" + instrumented + "\n"

    with tempfile.TemporaryDirectory() as tmp:
        prog = os.path.join(tmp, "combined.py")
        result_file = os.path.join(tmp, "counts.json")
        with open(prog, "w", encoding="utf-8", newline="\n") as f:
            f.write(combined)
        env = dict(os.environ, CIE_RESULT=result_file, PYTHONIOENCODING="utf-8")
        timed_out, returncode, stderr = False, None, ""
        try:
            proc = subprocess.run([sys.executable, prog], cwd=tmp, env=env,
                                  capture_output=True, text=True, timeout=timeout)
            returncode, stderr = proc.returncode, proc.stderr or ""
        except subprocess.TimeoutExpired:
            timed_out = True
        except Exception as e:  # spawn failure
            return {"static": static, "executed": 0, "passed": 0, "returncode": None,
                    "timed_out": False, "error": f"spawn error: {e}"}
        counts = {"executed": 0, "passed": 0}
        if os.path.exists(result_file):
            try:
                with open(result_file, encoding="utf-8") as f:
                    counts = json.load(f)
            except (OSError, ValueError):
                pass

    error = None
    if timed_out:
        error = f"timeout ({timeout}s)"
    elif returncode != 0:
        error = "exit %s: %s" % (returncode, stderr.strip().splitlines()[-1][:200] if stderr.strip() else "")
    return {"static": static, "executed": counts.get("executed", 0),
            "passed": counts.get("passed", 0), "returncode": returncode,
            "timed_out": timed_out, "error": error}


def score(r):
    """(pass_rate, solved, summary) from grade_edited() counts."""
    denom = max(r["static"], r["executed"])
    pass_rate = (r["passed"] / denom) if denom else 0.0
    solved = (r["returncode"] == 0 and not r["timed_out"]
              and r["executed"] >= r["static"] and r["passed"] == r["executed"]
              and r["executed"] > 0)
    summary = "%d/%d asserts passed (%d executed)" % (r["passed"], denom, r["executed"])
    if r["error"]:
        summary += " — " + r["error"]
    return pass_rate, (1.0 if solved else 0.0), summary


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "fixtures", task_id, "tests.py"), encoding="utf-8") as f:
        tests_src = f.read()

    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        pass_rate, solved, summary = 0.0, 0.0, "output/%s not found" % DELIVERABLE
    else:
        with open(deliverable, encoding="utf-8", errors="replace") as f:
            edited_src = f.read()
        pass_rate, solved, summary = score(grade_edited(edited_src, tests_src))

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "pass_rate", "score": round(pass_rate, 6),
             "description": "Fraction of hidden asserts that pass against the edited "
                            "module (each assert scored independently — continuous "
                            "partial credit). Asserts cover the requested change and "
                            "the module's pre-existing public behavior.",
             "detail": summary},
            {"name": "solved", "score": solved,
             "description": "All-or-nothing: 1.0 iff the combined run exited cleanly "
                            "and every hidden assert passed.",
             "detail": summary},
        ],
    }
    out_dir = os.path.dirname(os.path.abspath(result_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
