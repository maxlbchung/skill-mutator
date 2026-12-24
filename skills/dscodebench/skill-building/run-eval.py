#!/usr/bin/env python3
# GRADER for the dsc-* suites (DSCodeBench). Two roles in one file:
#
#   run-eval.py <task-id> <cell-cwd> <result-path>   harness contract (CWD = suite dir)
#   run-eval.py --job                                internal subprocess, job JSON on stdin
#
# Per task the fixtures hold (grader-only, never model inputs):
#   gold.py     reference implementation (module whose LAST top-level def is the target fn)
#   testgen.py  defines test_case_input_generator(n) -> list of input tuples/values
#   grade.json  {"func", "unpack", "n_tests", "timeout_sec"}
# and the suite dir an env.json with the package versions the golds were checked under.
#
# Grading follows the official DSCodeBench runner (run_test.py @ e75ef26): AST-inject
# random_state=42 into known stochastic sklearn/scipy APIs, generate n_tests seeded inputs, run
# the reference and the delivered module on the same inputs, and deep-compare the per-test
# return values (numpy/pandas/scipy.sparse/sklearn/lightgbm aware, tolerance-based).
# Deliberate deviations:
#   - the two modules run in SEPARATE processes that pickle each return value: a slow
#     reference cannot eat the candidate's time, and the candidate cannot reach the comparison;
#   - random/numpy are re-seeded before EVERY call, so one extra draw in test i does not
#     desynchronize tests i+1..n;
#   - a candidate exception (or timeout) on test i fails test i only (official zeroes the
#     whole task) — the loop needs the partial-credit gradient;
#   - float compares actually assert (official's math.isclose result was discarded);
#   - numpy scalars equal the Python scalars of the same kind (bool/int/float): specs say
#     "returns a float", which np.float64 and float both satisfy;
#   - KFold is left unshuffled unless the code asks for shuffling (official forces it, which
#     makes an explicit shuffle=False raise).
# Scoring: pass_rate = tests passed / n_tests (continuous), solved = 1.0 iff all pass.
#
# A bad deliverable (missing, a directory, unparsable, crashing, too slow) scores 0 under the
# same two test names. Exit code 3 with NO result means the setup is at fault (fixture or
# package missing, the reference itself failing or timing out in this environment): retried by
# the harness, never scored.

import ast
import importlib.metadata
import json
import os
import pickle
import shutil
import subprocess
import sys
import tempfile
import time

SOLUTION = "solution.py"
SEED = 42
PACKAGES = ["numpy", "pandas", "scipy", "scikit-learn", "lightgbm"]
GOLD_TIMEOUT = 240          # reference run + comparison; the build drops golds near it
MAX_OUTPUT = 50_000_000     # bytes of stderr; past it the run is killed


def infra(why):
    print("INFRA: " + why, file=sys.stderr)
    sys.exit(3)


# ─── internal subprocess (cwd = throwaway temp dir) ─────────────────────────────────────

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
                if name in ("KFold", "StratifiedKFold") and not any(
                        k.arg == "shuffle" and getattr(k.value, "value", None) is True
                        for k in node.keywords):
                    return node  # unshuffled folds draw nothing
                for k in node.keywords:
                    if k.arg == "random_state":
                        k.value = ast.Constant(seed)
                        break
                else:
                    node.keywords.append(ast.keyword("random_state", ast.Constant(seed)))
            return node
    try:
        return ast.unparse(T().visit(ast.parse(code)))
    except (SyntaxError, ValueError, RecursionError):
        return code  # let exec report it


def plain_scalar(x):
    """np.bool_/np.integer/np.floating -> bool/int/float; everything else unchanged."""
    import numpy as np
    return x.item() if isinstance(x, (np.bool_, np.integer, np.floating)) else x


def deep_compare(result, ans, top=False):
    """Raise (assert) on mismatch."""
    import math
    import numpy as np
    import pandas as pd
    import scipy.sparse
    import sklearn.base
    try:
        import lightgbm as lgb
    except ImportError:
        lgb = None

    result, ans = plain_scalar(result), plain_scalar(ans)
    if top or isinstance(result, tuple):
        assert type(result) == type(ans), "return type %s != expected %s" % (
            type(result).__name__, type(ans).__name__)
    if isinstance(result, tuple):
        assert len(result) == len(ans)
        for r, a in zip(result, ans):
            deep_compare(r, a, top=True)  # a returned tuple is several return values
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


def run_module(job):
    """Exec module + generator in a fresh namespace, then call the target on each generated
    input. Yields one pickled record per call: ("ok", value) or ("err", why). Raises iff the
    module itself or the generator fails."""
    import random
    import numpy as np
    ns = {"__name__": "dsc_module"}
    exec(compile(inject_random_state(job["code"]) + "\n\n" + inject_random_state(job["testgen"]),
                 "<module>", "exec"), ns)
    random.seed(SEED)
    np.random.seed(SEED)
    cases, fn = ns["test_case_input_generator"](job["n"]), ns[job["func"]]
    for i, tc in enumerate(cases):
        random.seed(job["call_seed"] + i)
        np.random.seed(job["call_seed"] + i)
        try:
            record = pickle.dumps(("ok", fn(*tc) if job["unpack"] else fn(tc)))
        except BaseException as e:  # noqa: BLE001 — solution code can raise anything
            record = pickle.dumps(("err", "%s: %s" % (type(e).__name__, str(e)[:300])))
        yield record


def candidate_job(job):
    # Records are flushed one by one: a crash or timeout at test i keeps tests 0..i-1.
    with open(job["records"], "wb") as f:
        try:
            for record in run_module(job):
                f.write(record)
                f.flush()
        except BaseException as e:  # noqa: BLE001
            f.write(pickle.dumps(("fatal", "%s: %s" % (type(e).__name__, str(e)[:300]))))


def read_records(path):
    records = []
    try:
        with open(path, "rb") as f:
            while True:
                try:
                    records.append(pickle.load(f))
                except EOFError:
                    return records
                except Exception as e:  # noqa: BLE001 — truncated by a kill mid-write
                    return records + [("err", "unreadable return value: %s" % e)]
    except OSError:
        return records


def gold_job(job):
    t0 = time.monotonic()
    golds = [pickle.loads(r) for r in run_module(job)]
    bad = next((i for i, (kind, _) in enumerate(golds) if kind != "ok"), None)
    if bad is not None:
        return {"infra": "reference call %d raised %s" % (bad + 1, golds[bad][1])}
    if len(golds) != job["n"]:
        return {"infra": "generator made %d inputs, not %d" % (len(golds), job["n"])}
    seconds = time.monotonic() - t0
    outs, results, first_fail = read_records(job["records"]), [], None
    for i, (_, gold) in enumerate(golds):
        kind, value = outs[i] if i < len(outs) else ("err", job["ended"])
        why = {"err": "call raised: %s", "fatal": "solution module error: %s"}.get(kind, "%s") % (value,) \
            if kind != "ok" else None
        if kind == "ok":
            try:
                deep_compare(value, gold, top=True)
            except BaseException as e:  # noqa: BLE001
                why = "wrong value (%s: %s)" % (type(e).__name__, str(e)[:150])
        results.append(0 if why else 1)
        if why and first_fail is None:
            first_fail = "test %d/%d: %s" % (i + 1, job["n"], why)
    return {"results": results, "first_fail": first_fail, "gold_seconds": round(seconds, 1)}


def run_job():
    import warnings
    warnings.filterwarnings("ignore")
    job = json.loads(sys.stdin.readline())
    if job["role"] == "candidate":
        return candidate_job(job)
    try:
        verdict = gold_job(job)
    except BaseException as e:  # noqa: BLE001
        verdict = {"infra": "reference module failed: %s: %s" % (type(e).__name__, e)}
    with open(job["out"], "w", encoding="utf-8") as f:
        json.dump(verdict, f)


# ─── grader entry (harness contract) ────────────────────────────────────────────────────

def spawn_job(script, job, tmp, timeout):
    """Run one --job subprocess. Returns None, or why it ended early."""
    # One thread per job. With several graders at once, thread pools the size of the machine fight
    # over its cores and a 3-second LightGBM fit takes minutes. LightGBM's sklearn API ignores
    # OMP_NUM_THREADS and asks joblib for the core count, which LOKY_MAX_CPU_COUNT sets.
    env = dict(os.environ, PYTHONWARNINGS="ignore", PYTHONHASHSEED="0", OMP_NUM_THREADS="1",
               OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1", LOKY_MAX_CPU_COUNT="1")
    with tempfile.TemporaryFile() as err:
        try:
            p = subprocess.Popen([sys.executable, script, "--job"], cwd=tmp, env=env,
                                 stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err)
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
                    note = "timeout (%ds for all %d tests)" % (timeout, job["n"])
                elif os.fstat(err.fileno()).st_size > MAX_OUTPUT:
                    note = "output limit"
        if note:
            p.kill()
            p.wait()
            return note
        err.seek(max(0, os.fstat(err.fileno()).st_size - 300))
        return None if p.returncode == 0 else "process died (exit %s): %s" % (
            p.returncode, err.read().decode("utf-8", "replace").strip())


def package_versions():
    out = {}
    for name in PACKAGES:
        try:
            out[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            out[name] = None
    return out


def grade(sol_code, key, call_seed=SEED):
    """Grade solution source against a fixture ({gold.py, testgen.py, grade.json} contents).
    Returns gold_job's verdict ("infra" set iff the reference is at fault). The build runs this
    on the reference itself, and once more with another call_seed to spot references whose
    output hangs on the exact order of their random draws."""
    cfg = key["grade.json"]
    job = {"testgen": key["testgen.py"], "func": cfg["func"], "unpack": cfg["unpack"], "n": cfg["n_tests"]}
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as work, \
            tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as private:
        records, out = os.path.join(private, "records.pkl"), os.path.join(private, "out.json")
        # From a copy: the path of the running script must not lead the candidate to the fixtures.
        script = shutil.copyfile(os.path.abspath(__file__), os.path.join(private, "job.py"))
        ended = spawn_job(script, dict(job, role="candidate", code=sol_code, records=records, call_seed=call_seed),
                          work, cfg["timeout_sec"])
        crash = spawn_job(script, dict(job, role="gold", code=key["gold.py"], records=records, out=out, call_seed=SEED,
                               ended=ended or "ended before this test"), private, GOLD_TIMEOUT)
        if crash:
            return {"infra": "reference run: " + crash}
        with open(out, encoding="utf-8") as f:
            return json.load(f)


def main():
    if sys.argv[1:] == ["--job"]:
        return run_job()
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    here, key = os.path.join("fixtures", task_id), {}
    try:
        for name in ("gold.py", "testgen.py", "grade.json"):
            with open(os.path.join(here, name), encoding="utf-8") as f:
                key[name] = f.read()
        key["grade.json"] = json.loads(key["grade.json"])
        n = key["grade.json"]["n_tests"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        infra("answer key in %s is missing or broken: %r" % (here, e))

    drift = ""
    if os.path.exists("env.json"):
        with open("env.json", encoding="utf-8") as f:
            built, have = json.load(f)["packages"], package_versions()
        drift = ", ".join("%s %s (golds checked under %s)" % (k, have.get(k), v)
                          for k, v in built.items() if have.get(k) != v)
        if drift:
            print("WARNING: package drift: " + drift, file=sys.stderr)

    solution = os.path.join(cell_cwd, "output", SOLUTION)
    passed, detail = 0, None
    if not os.path.isfile(solution):
        detail = "output/%s not found" % SOLUTION
    else:
        try:
            with open(solution, encoding="utf-8-sig") as f:  # tolerate a BOM
                sol_code = f.read()
        except UnicodeDecodeError as e:
            detail = "output/%s is not UTF-8: %s" % (SOLUTION, e)
        else:
            verdict = grade(sol_code, key)
            if "infra" in verdict:
                infra(verdict["infra"] + ("; package drift: " + drift if drift else ""))
            passed, detail = sum(verdict["results"]), verdict["first_fail"]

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
