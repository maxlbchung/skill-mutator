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
raised while evaluating it) is RECORDED rather than aborting the run, and the edited
module, then the instrumented tests, run once in one namespace in a subprocess. The
module name is not "__main__", so a demo or unittest.main() behind the deliverable's
main guard does not fire. Counters are dumped via atexit, so a crash in non-assert
setup code still reports the asserts that ran before it.

SENTINELS: an `assert <constant falsy>` (assert False / assert 0) is not a test — it
is an unreachable-on-correct-code marker inside an expected-exception guard
(`try: f(); assert False, "should raise"; except SomeError: pass` — 21 of the 83
stdlib instances use it). Sentinels are EXCLUDED from the static count; REACHING one
at runtime records a failure (the expected exception did not fire) and execution
continues, which is stricter than the upstream harness when the guard would have
swallowed the AssertionError, and finer-grained when it would have crashed the block.

The fixture's grade.json (measured by build-suites.py with this very grader) holds
    gold_asserts        how many asserts execute against the reference edit — the
                        denominator, so a crash halfway through a loop of asserts
                        cannot score as if the remaining iterations did not exist
    before_pass_rate    the raw pass rate of the UNEDITED module

    raw                 passed / max(static, gold_asserts, executed)
    pass_rate           max(0, (raw - before_pass_rate) / (1 - before_pass_rate)):
                        returning code.py untouched earns 0, breaking it earns 0,
                        and only progress beyond the starting code earns credit
    solved              1.0 iff the process exited cleanly, every executed assert
                        passed, and at least the full number of asserts executed

Deterministic: fixed timeout for the whole block, fixed hash seed, `random` seeded
before the tests. A missing, unparsable, crashing, or timed-out deliverable (or a
directory in its place) scores 0 with the reason in detail. Exit code 3 with NO result
means the SUITE is at fault (tests.py or grade.json missing or broken, a module the
tests import not installed, Python cannot be started) — retried, never scored.
"""

import ast
import importlib.util
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time

DELIVERABLE = "edited.py"
TIMEOUT_SEC = 30

MAX_OUTPUT = 50_000_000  # bytes of stdout or stderr; past it the program is killed

# Runs the edited module, then the instrumented tests in the same namespace. Everything the
# deliverable could use to fake a score — the tests, the result path, the random key that names
# the recorder and signs the counts — arrives on stdin and is consumed before its code runs, so
# argv, the environment and the files beside it name none of them.
DRIVER = '''
import atexit, json, random, sys, types
job = json.loads(sys.stdin.readline())
with open(sys.argv[1], encoding="utf-8") as f:
    edited = compile(f.read(), sys.argv[1], "exec")
sys.argv = sys.argv[1:]
counts = {"key": job["key"], "executed": 0, "passed": 0}
def record(ok):
    counts["executed"] += 1
    counts["passed"] += bool(ok)
def dump(open=open, dumps=json.dumps, path=job["result"]):
    with open(path, "w") as f:
        f.write(dumps(counts))
atexit.register(dump)
module = sys.modules["edited"] = types.ModuleType("edited")
module.__file__ = sys.argv[0]
exec(edited, module.__dict__)
random.seed(0)
module.__dict__[job["key"]] = record
exec(compile(job["tests"], "<tests>", "exec"), module.__dict__)
'''


def infra(why):
    print("INFRA: " + why, file=sys.stderr)
    sys.exit(3)


def _is_sentinel(node):
    """assert False / assert 0 — an unreachable-on-correct-code marker, not a test."""
    return isinstance(node.test, ast.Constant) and not node.test.value


class _Instrument(ast.NodeTransformer):
    """Wrap every `assert` in try/except: record pass, record fail, keep going.
    Sentinel asserts just record a failure when reached (and don't raise)."""

    def __init__(self, recorder):
        self.recorder = recorder

    def visit_Assert(self, node):
        rec = lambda ok: ast.Expr(ast.Call(
            ast.Name(self.recorder, ast.Load()), [ast.Constant(ok)], []))
        if _is_sentinel(node):
            return ast.copy_location(rec(False), node)
        wrapped = ast.Try(
            body=[node, rec(True)],
            handlers=[ast.ExceptHandler(type=ast.Name("Exception", ast.Load()),
                                        name=None, body=[rec(False)])],
            orelse=[], finalbody=[])
        return ast.copy_location(wrapped, node)


def run_program(prog, cwd, job, timeout):
    """Run the edited module and the tests through DRIVER; returns (returncode, stderr, note), note being
    None unless it was killed. Output goes to files so a print loop cannot fill our memory."""
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONHASHSEED="0")
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            p = subprocess.Popen([sys.executable, "-c", DRIVER, prog], cwd=cwd, env=env,
                                 stdin=subprocess.PIPE, stdout=out, stderr=err)
        except OSError as e:
            infra("cannot start Python: %s" % e)
        try:
            p.stdin.write((json.dumps(job) + "\n").encode("utf-8"))
            p.stdin.close()
        except OSError:
            pass
        deadline, note = time.monotonic() + timeout, None
        while note is None:
            try:
                p.wait(0.05)
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() > deadline:
                    note = f"timeout ({timeout}s)"
                elif max(os.fstat(f.fileno()).st_size for f in (out, err)) > MAX_OUTPUT:
                    note = "output limit"
        if note:
            p.kill()
            p.wait()
        err.seek(max(0, os.fstat(err.fileno()).st_size - 4000))
        return p.returncode, err.read().decode("utf-8", "replace"), note


def grade_edited(edited_src, tests_src, timeout=TIMEOUT_SEC):
    """Run edited module + instrumented tests once; return raw counts.

    Returns {static, executed, passed, returncode, timed_out, error} — error is a
    short human string for the first blocking problem, or None."""
    try:
        tree = ast.parse(tests_src)
    except (SyntaxError, ValueError) as e:
        infra(f"tests source unparsable: {e}")
    static = sum(isinstance(n, ast.Assert) and not _is_sentinel(n)
                 for n in ast.walk(tree))
    if not static:
        infra("tests source holds no asserts")
    try:
        ast.parse(edited_src)
    except (SyntaxError, ValueError, RecursionError, MemoryError) as e:
        return {"static": static, "executed": 0, "passed": 0, "returncode": None,
                "timed_out": False, "error": f"deliverable is not valid Python: {e}"}

    key = "_r" + secrets.token_hex(12)
    instrumented = ast.unparse(ast.fix_missing_locations(_Instrument(key).visit(tree)))

    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp, \
            tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as private:
        prog = os.path.join(tmp, "edited.py")
        result_file = os.path.join(private, "counts.json")
        with open(prog, "w", encoding="utf-8", newline="\n") as f:
            f.write(edited_src)
        job = {"tests": instrumented, "key": key, "result": result_file}
        returncode, stderr, note = run_program(prog, tmp, job, timeout)
        counts = {"executed": 0, "passed": 0}
        if note is None and os.path.exists(result_file):
            try:
                with open(result_file, encoding="utf-8") as f:
                    dumped = json.load(f)
                if dumped.pop("key") == key:
                    counts = dumped
            except (OSError, ValueError, KeyError, AttributeError):
                pass

    error = note
    if note is None and returncode != 0:
        error = "exit %s: %s" % (returncode, stderr.strip().splitlines()[-1][:200] if stderr.strip() else "")
    return {"static": static, "executed": counts["executed"], "passed": counts["passed"],
            "returncode": returncode, "timed_out": note is not None, "error": error}


def raw_pass_rate(r, gold_asserts=0):
    return r["passed"] / max(r["static"], gold_asserts, r["executed"])


def score(r, grade):
    """(pass_rate, solved, summary) from grade_edited() counts and the fixture's grade.json."""
    full, before = max(r["static"], grade["gold_asserts"]), grade["before_pass_rate"]
    raw = raw_pass_rate(r, grade["gold_asserts"])
    solved = (r["returncode"] == 0 and not r["timed_out"]
              and r["executed"] >= full and r["passed"] == r["executed"])
    summary = "%d/%d asserts passed (%d executed; the unedited code passes %d%%)" % (
        r["passed"], max(full, r["executed"]), r["executed"], round(100 * before))
    if r["error"]:
        summary += " — " + r["error"]
    return max(0.0, (raw - before) / (1 - before)), (1.0 if solved else 0.0), summary


def load_key(fixture):
    """(tests source, grade.json) — anything wrong here is the suite's fault, not the skill's."""
    try:
        with open(os.path.join(fixture, "tests.py"), encoding="utf-8") as f:
            tests_src = f.read()
        with open(os.path.join(fixture, "grade.json"), encoding="utf-8") as f:
            grade = json.load(f)
        assert grade["gold_asserts"] > 0 and 0 <= grade["before_pass_rate"] < 1, "bad grade.json"
        tree = ast.parse(tests_src)
    except (OSError, ValueError, SyntaxError, KeyError, TypeError, AssertionError) as e:
        infra(f"answer key in {fixture} is missing or broken: {e!r}")
    for n in ast.walk(tree):
        names = [a.name for a in n.names] if isinstance(n, ast.Import) else \
            [n.module] if isinstance(n, ast.ImportFrom) and n.module and not n.level else []
        for name in names:
            if importlib.util.find_spec(name.split(".")[0]) is None:
                infra(f"the tests import {name}, which is not installed")
    return tests_src, grade


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    here = os.path.dirname(os.path.abspath(__file__))
    tests_src, grade = load_key(os.path.join(here, "fixtures", task_id))

    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    pass_rate, solved = 0.0, 0.0
    if not os.path.isfile(deliverable):
        summary = "output/%s not found" % DELIVERABLE
    else:
        try:
            with open(deliverable, encoding="utf-8-sig") as f:  # tolerate a BOM
                edited_src = f.read()
        except UnicodeDecodeError as e:
            summary = "output/%s is not UTF-8: %s" % (DELIVERABLE, e)
        else:
            pass_rate, solved, summary = score(grade_edited(edited_src, tests_src), grade)

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "pass_rate", "score": round(pass_rate, 6),
             "description": "Hidden asserts passing beyond what the unedited module already "
                            "passes, rescaled to 0-1 (each assert scored independently — "
                            "continuous partial credit). Asserts cover the requested change "
                            "and the module's pre-existing public behavior.",
             "detail": summary},
            {"name": "solved", "score": solved,
             "description": "All-or-nothing: 1.0 iff the combined run exited cleanly "
                            "and every hidden assert passed.",
             "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
