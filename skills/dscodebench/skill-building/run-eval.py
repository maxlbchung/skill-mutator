#!/usr/bin/env python3
# GRADER for the dsc-* suites (DSCodeBench). Two roles in one file:
#
#   run-eval.py <task-id> <cell-cwd> <result-path>       harness contract (CWD = suite dir)
#   run-eval.py --harness <fixture-dir> <solution.py> <out-json>   internal subprocess
#
# Per task the fixtures hold (grader-only, never model inputs):
#   gold.py     reference implementation (module whose LAST top-level def is the target fn)
#   testgen.py  defines test_case_input_generator(n) -> list of input tuples/values
#   grade.json  {"func", "unpack", "n_tests", "timeout_sec"}
#
# Grading mirrors the official DSCodeBench runner (run_test.py @ e75ef26): seed
# random/numpy to 42 and AST-inject random_state=42 into known stochastic sklearn/scipy
# APIs, generate n_tests inputs, run the reference module and the delivered module each in
# its own namespace on the same (re-seeded) input stream, and deep-compare the per-test
# return values (numpy/pandas/scipy.sparse/sklearn/lightgbm aware, tolerance-based).
# Deviations from the official runner, both deliberate:
#   - a candidate exception on test i fails test i only (official zeroes the whole task) —
#     the loop needs the partial-credit gradient;
#   - float compares actually assert (official's math.isclose result was discarded).
# Scoring: pass_rate = tests passed / n_tests (continuous), solved = 1.0 iff all pass.
# Missing/crashing/timed-out solutions score 0 instead of raising.

import ast
import json
import os
import subprocess
import sys
import tempfile

SOLUTION = "solution.py"
SEED = 42

# ─── harness (runs in a subprocess, cwd = throwaway temp dir) ───────────────────────────

RANDOM_STATE_APIS = [  # official list (run_test.py add_random_seed_into_functions)
    "RatioUniforms", "RandomForestClassifier", "RandomForestRegressor", "KFold",
    "StratifiedKFold", "LinearSVC", "MLPRegressor", "train_test_split", "make_regression",
    "make_classification",
]


def inject_random_state(code, seed=SEED):
    class T(ast.NodeTransformer):
        def visit_Call(self, node):
            self.generic_visit(node)
            name = node.func.id if isinstance(node.func, ast.Name) else (
                node.func.attr if isinstance(node.func, ast.Attribute) else None)
            if name in RANDOM_STATE_APIS:
                if name in ("KFold", "StratifiedKFold"):
                    if not any(k.arg == "shuffle" for k in node.keywords):
                        node.keywords.append(ast.keyword("shuffle", ast.Constant(True)))
                for k in node.keywords:
                    if k.arg == "random_state":
                        k.value = ast.Constant(seed)
                        break
                else:
                    node.keywords.append(ast.keyword("random_state", ast.Constant(seed)))
            return node
    try:
        return ast.unparse(T().visit(ast.parse(code)))
    except SyntaxError:
        return code


def deep_compare(result, ans):
    """Raise (assert) on mismatch. Types already checked equal by caller at the top level."""
    import math
    import numpy as np
    import pandas as pd
    import scipy.sparse
    import sklearn.base
    try:
        import lightgbm as lgb
    except ImportError:
        lgb = None

    if isinstance(result, tuple):
        assert len(result) == len(ans)
        for r, a in zip(result, ans):
            assert type(r) == type(a)
            deep_compare(r, a)
    elif isinstance(result, sklearn.base.BaseEstimator):
        assert str(result.get_params()) == str(ans.get_params())
    elif lgb is not None and isinstance(result, lgb.basic.Booster):
        assert result.dump_model() == ans.dump_model()
    elif lgb is not None and isinstance(result, lgb.basic.Dataset):
        assert np.allclose(result.get_data(), ans.get_data(), equal_nan=True)
    elif scipy.sparse.issparse(result):
        assert result.shape == ans.shape and result.nnz == ans.nnz
        assert np.allclose(result.toarray(), ans.toarray(), equal_nan=True)
    elif isinstance(result, dict):
        assert set(result) == set(ans)
        for k in result:
            deep_compare(result[k], ans[k])
    elif isinstance(result, list):
        assert len(result) == len(ans)
        for r, a in zip(result, ans):
            deep_compare(r, a)
    elif isinstance(result, np.ma.MaskedArray):
        assert np.ma.allclose(result, ans)
    elif isinstance(result, np.ndarray):
        assert result.shape == ans.shape
        try:
            assert np.allclose(result, ans, equal_nan=True)
        except TypeError:  # non-numeric dtype (strings, objects)
            assert np.array_equal(result, ans)
    elif isinstance(result, pd.DataFrame):
        pd.testing.assert_frame_equal(result, ans)
    elif isinstance(result, pd.Series):
        pd.testing.assert_series_equal(result, ans)
    elif isinstance(result, float):
        assert (math.isnan(result) and math.isnan(ans)) or \
            math.isclose(result, ans, rel_tol=1e-5, abs_tol=1e-8)
    else:
        assert result == ans


def run_module(code, testgen, func, unpack, n):
    """Exec module + generator in a fresh namespace, seed, generate n inputs, call the
    target function per input. Returns (outputs, err) — err set iff the module itself or
    the generator failed (per-call failures become _CallFailed markers)."""
    import random
    import numpy as np
    ns = {"__name__": "dsc_module"}
    try:
        exec(compile(code + "\n\n" + testgen, "<module>", "exec"), ns)
        random.seed(SEED)
        np.random.seed(SEED)
        cases = ns["test_case_input_generator"](n)
        fn = ns[func]
    except BaseException as e:  # noqa: BLE001 — solution code can raise anything
        return None, "%s: %s" % (type(e).__name__, e)
    outs = []
    for tc in cases:
        try:
            outs.append(fn(*tc) if unpack else fn(tc))
        except BaseException as e:  # noqa: BLE001
            outs.append(_CallFailed("%s: %s" % (type(e).__name__, e)))
    return outs, None


class _CallFailed:
    def __init__(self, why):
        self.why = why


def harness(fixture_dir, solution_path, out_path):
    import warnings
    warnings.filterwarnings("ignore")

    def read(name):
        with open(os.path.join(fixture_dir, name), encoding="utf-8") as f:
            return f.read()

    cfg = json.loads(read("grade.json"))
    gold_code = inject_random_state(read("gold.py"))
    testgen = inject_random_state(read("testgen.py"))
    with open(solution_path, encoding="utf-8") as f:
        sol_code = inject_random_state(f.read())

    devnull = open(os.devnull, "w")
    real_stdout, sys.stdout = sys.stdout, devnull  # solution prints must not leak
    try:
        gold_outs, gold_err = run_module(gold_code, testgen, cfg["func"], cfg["unpack"], cfg["n_tests"])
        sol_outs, sol_err = run_module(sol_code, testgen, cfg["func"], cfg["unpack"], cfg["n_tests"])
    finally:
        sys.stdout = real_stdout
        devnull.close()

    results, first_fail = [], None
    if gold_err:
        results, first_fail = [0] * cfg["n_tests"], "GRADER BUG — gold failed: " + gold_err
    elif sol_err:
        results, first_fail = [0] * cfg["n_tests"], "solution module error: " + sol_err
    else:
        for i, (g, s) in enumerate(zip(gold_outs, sol_outs)):
            ok, why = False, None
            if isinstance(g, _CallFailed):
                why = "GRADER BUG — gold call failed: " + g.why
            elif isinstance(s, _CallFailed):
                why = "call raised: " + s.why
            elif type(g) != type(s):
                why = "return type %s != expected %s" % (type(s).__name__, type(g).__name__)
            else:
                try:
                    deep_compare(s, g)
                    ok = True
                except BaseException as e:  # noqa: BLE001
                    why = "wrong value (%s: %s)" % (type(e).__name__, str(e)[:150])
            results.append(1 if ok else 0)
            if not ok and first_fail is None:
                first_fail = "test %d/%d: %s" % (i + 1, cfg["n_tests"], why)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"results": results, "first_fail": first_fail}, f)


# ─── grader entry (harness contract) ────────────────────────────────────────────────────

def main():
    if len(sys.argv) == 5 and sys.argv[1] == "--harness":
        return harness(sys.argv[2], sys.argv[3], sys.argv[4])
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    fixture_dir = os.path.abspath(os.path.join("fixtures", task_id))
    with open(os.path.join(fixture_dir, "grade.json"), encoding="utf-8") as f:
        cfg = json.load(f)
    n = cfg["n_tests"]
    solution = os.path.abspath(os.path.join(cell_cwd, "output", SOLUTION))

    passed, detail = 0, None
    if not os.path.exists(solution):
        detail = "output/%s not found" % SOLUTION
    else:
        with tempfile.TemporaryDirectory() as tmp:
            out_json = os.path.join(tmp, "harness-out.json")
            env = dict(os.environ, PYTHONWARNINGS="ignore", OMP_NUM_THREADS="2")
            try:
                proc = subprocess.run(
                    [sys.executable, os.path.abspath(__file__), "--harness",
                     fixture_dir, solution, out_json],
                    cwd=tmp, env=env, capture_output=True, text=True,
                    timeout=cfg["timeout_sec"])
                if os.path.exists(out_json):
                    with open(out_json, encoding="utf-8") as f:
                        r = json.load(f)
                    passed = sum(r["results"])
                    detail = r["first_fail"]
                else:
                    detail = "harness crashed (exit %s): %s" % (
                        proc.returncode, (proc.stderr or "")[-300:].strip())
            except subprocess.TimeoutExpired:
                detail = "timeout (%ds for all %d tests)" % (cfg["timeout_sec"], n)

    summary = "%d/%d tests passed" % (passed, n) + (" — " + detail if detail else "")
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "pass_rate", "score": round(passed / n, 6), "detail": summary},
            {"name": "solved", "score": 1.0 if passed == n else 0.0, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
