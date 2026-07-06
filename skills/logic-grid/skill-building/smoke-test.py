#!/usr/bin/env python3
# Zero-spend smoke test for the logic suites' graders. For every task in both suites it fakes a
# cell directory and checks the grader end to end:
#   1. canonical solution as the model output  -> cell_accuracy 1.0, solved 1.0
#   2. two values swapped within a category    -> cell_accuracy in (0,1), solved 0.0
#   3. invalid JSON output                     -> both 0.0 (valid result.json, no crash)
#   4. missing output file                     -> both 0.0
#
# Usage: python smoke-test.py   (run from this directory)

import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.abspath(__file__))
SUITES = ["logic-train", "logic-test"]


def run_grader(suite_dir, task_id, cell_dir):
    result_path = os.path.join(cell_dir, "result.json")
    proc = subprocess.run(
        [sys.executable, "run-eval.py", task_id, cell_dir, result_path],
        cwd=suite_dir, capture_output=True, text=True,
    )
    assert proc.returncode == 0, f"grader failed for {task_id}: {proc.stderr}"
    with open(result_path, encoding="utf-8") as f:
        result = json.load(f)
    assert result["schemaVersion"] == 1
    tests = {t["name"]: t["score"] for t in result["tests"]}
    assert set(tests) == {"cell_accuracy", "solved"}
    for score in tests.values():
        assert isinstance(score, (int, float)) and 0.0 <= score <= 1.0
    return tests


def make_cell(solution_text=None):
    cell = tempfile.mkdtemp(prefix="logic-smoke-")
    if solution_text is not None:
        os.makedirs(os.path.join(cell, "output"))
        with open(os.path.join(cell, "output", "solution.json"), "w", encoding="utf-8") as f:
            f.write(solution_text)
    return cell


def main():
    failures = 0
    for suite in SUITES:
        suite_dir = os.path.join(os.path.dirname(ROOT), "eval", suite)
        fixtures = os.path.join(suite_dir, "fixtures")
        for task_id in sorted(os.listdir(fixtures)):
            with open(os.path.join(fixtures, task_id, "solution.json"), encoding="utf-8") as f:
                canonical = json.load(f)

            cases = []

            # 1. perfect output
            cell = make_cell(json.dumps(canonical))
            cases.append(("perfect", run_grader(suite_dir, task_id, cell),
                          lambda t: t["cell_accuracy"] == 1.0 and t["solved"] == 1.0))
            shutil.rmtree(cell)

            # 2. two values swapped in the first non-position category
            wrong = json.loads(json.dumps(canonical))
            cat = next(k for k in wrong["houses"][0] if k != "position")
            wrong["houses"][0][cat], wrong["houses"][1][cat] = wrong["houses"][1][cat], wrong["houses"][0][cat]
            cell = make_cell(json.dumps(wrong))
            cases.append(("swapped", run_grader(suite_dir, task_id, cell),
                          lambda t: 0.0 < t["cell_accuracy"] < 1.0 and t["solved"] == 0.0))
            shutil.rmtree(cell)

            # 3. garbage output
            cell = make_cell("this is { not json")
            cases.append(("garbage", run_grader(suite_dir, task_id, cell),
                          lambda t: t["cell_accuracy"] == 0.0 and t["solved"] == 0.0))
            shutil.rmtree(cell)

            # 4. missing output
            cell = make_cell(None)
            cases.append(("missing", run_grader(suite_dir, task_id, cell),
                          lambda t: t["cell_accuracy"] == 0.0 and t["solved"] == 0.0))
            shutil.rmtree(cell)

            for name, tests, check in cases:
                ok = check(tests)
                if not ok:
                    failures += 1
                print(f"{suite}/{task_id} {name:8s} cell_accuracy={tests['cell_accuracy']} solved={tests['solved']} {'ok' if ok else 'FAIL'}")

    if failures:
        sys.exit(f"{failures} smoke-test case(s) failed")
    print("all smoke tests passed")


if __name__ == "__main__":
    main()
