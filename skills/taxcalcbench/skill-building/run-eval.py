#!/usr/bin/env python3
"""run-eval.py <task-id> <cell-dir> <result-path>: score output/return.txt with upstream's evaluator.

Tests: `lines` (share of scored form lines exactly right) and `solved` (all right: upstream's strict
"correct return"). Also writes grader-report.txt into the cell: mutation evidence for train tasks.
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SB = HERE if os.path.basename(HERE) == "skill-building" else os.path.normpath(os.path.join(HERE, "..", "..", "skill-building"))
sys.path.insert(0, os.path.join(SB, "data", "tax-calc-bench"))
from tax_calc_bench.tax_return_evaluator import TaxReturnEvaluator  # noqa: E402


def main():
    tid, cell, out = sys.argv[1:4]
    fx = os.path.join("fixtures", tid)
    meta = json.load(open(os.path.join(fx, "meta.json")))
    path = os.path.join(cell, "output", "return.txt")
    if os.path.isfile(path):
        text = open(path, encoding="utf-8", errors="replace").read()
        r = TaxReturnEvaluator().evaluate(text, open(os.path.join(fx, "expected.xml"), encoding="utf-8").read(),
                                          tax_year="ty25", jurisdiction=meta["jurisdiction"])
        lines, solved, report = r.correct_by_line_score, float(r.strictly_correct_return), r.report
    else:  # upstream reads a missing line as 0, so an empty answer would earn points on zero lines
        lines, solved, report = 0.0, 0.0, "no output/return.txt was written"
    with open(os.path.join(cell, "grader-report.txt"), "w", encoding="utf-8") as f:
        f.write(report + "\n")
    wrong = [ln for ln in report.splitlines() if "✗" in ln]
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": 1, "tests": [
            {"name": "lines", "score": lines, "detail": "; ".join(wrong)[:1500] or report.splitlines()[0][:200]},
            {"name": "solved", "score": solved}]}, f)


if __name__ == "__main__":
    main()
