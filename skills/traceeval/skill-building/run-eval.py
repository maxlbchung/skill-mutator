#!/usr/bin/env python3
# Grader for the trc-* suites: edge-level P/R/F1 of a predicted runtime call graph.
#
# Suite runner contract. Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot. Ground truth is fixtures/<task-id>/expected.json — the
# tracer-witnessed {caller: [callees]} dict — with the language in fixtures/<task-id>/
# meta.json. The deliverable is <cell-cwd>/output/callgraph.json in the same schema.
#
# Both sides are flattened to (caller, callee) edge SETS and normalized identically with
# the benchmark's own vendored normalize_edges module: "init" collapses constructor
# surface forms (Foo vs Foo.__init__ / Foo.constructor), "stdlib" drops edges whose
# either endpoint is a standard-library/builtin call (the Python tracer cannot see
# C-implemented builtins while the JS tracer records them — symmetric dropping is what
# makes the two languages gradable by one rule). Scoring:
#   edge_f1 = F1 of predicted vs true edges   (the gradient)
#   solved  = 1.0 iff the normalized edge sets are identical
# A missing or unusable deliverable (non-JSON, wrong shape, not a file) scores 0 on both
# tests. A broken fixture (answer key or meta.json) is an infrastructure failure, not a
# zero: the grader exits with code 3 and writes no result. Deterministic.

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import normalize_edges as norm  # noqa: E402
except ImportError as e:
    print("grader infrastructure error: %s" % e, file=sys.stderr)
    sys.exit(3)

DELIVERABLE = "callgraph.json"
MODES = ["init", "stdlib"]


def edges(graph, language):
    """Flatten {caller: [callees]} into a normalized edge set — mirrors the benchmark's
    compute_metrics.edges_from_graph: transforms first, then drop the edge when either
    endpoint (or the whole caller) matches a drop predicate."""
    out = set()
    if not isinstance(graph, dict):
        return out
    for caller, callees in graph.items():
        if not isinstance(caller, str) or not isinstance(callees, list):
            continue
        c = norm.apply_transforms(caller.strip(), language, MODES)
        if norm.should_drop(c, language, MODES):
            continue
        for cee in callees:
            if not isinstance(cee, str):
                continue
            e = norm.apply_transforms(cee.strip(), language, MODES)
            if norm.should_drop(e, language, MODES):
                continue
            out.add((c, e))
    return out


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "meta.json"), encoding="utf-8") as f:
        language = json.load(f)["language"]
    with open(os.path.join("fixtures", task_id, "expected.json"), encoding="utf-8") as f:
        gt = edges(json.load(f), language)
    assert gt, "ground truth has no normalized edges — build should have filtered this task"

    produced, detail = set(), None
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        detail = "output/%s not found" % DELIVERABLE
    else:
        try:
            # utf-8-sig: Windows tools often prepend a BOM, which plain utf-8 JSON rejects
            with open(deliverable, encoding="utf-8-sig") as f:
                produced = edges(json.load(f), language)
        except Exception as e:
            produced = set()
            detail = "output/%s is not readable JSON: %s" % (DELIVERABLE, e)

    tp = len(gt & produced)
    p = tp / len(produced) if produced else 0.0
    r = tp / len(gt)
    f1 = 2 * p * r / (p + r) if (p + r) else 0.0
    summary = detail or "P=%.3f R=%.3f (%d predicted, %d true, %d matching edges)" % (
        p, r, len(produced), len(gt), tp)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "edge_f1", "score": round(f1, 6), "detail": summary},
            {"name": "solved", "score": 1.0 if produced == gt else 0.0, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # a bad deliverable is scored in main(); only the grader's own side escapes
        print("grader infrastructure error: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        sys.exit(3)
