#!/usr/bin/env python3
"""run-eval.py <task-id> <cell-dir> <result-path>: grade the final state of the cell's workspace.

Two tests: `solved` (upstream's strict pass) and `checks` (share of the task's checks met).
A lost workspace is an error, not a zero: the harness then re-runs the cell.
Also writes grader-report.txt into the cell, which becomes mutation evidence for train tasks.
"""
import json, os, sys

sys.path.insert(0, os.getcwd())
import provision as P  # noqa: E402


def line(r):
    return f"{r['type']} " + ", ".join(f"{k}={v}" for k, v in r["params"].items())


def main():
    tid, cell, out = sys.argv[1:4]
    with open(os.path.join("fixtures", tid, "ref.json")) as f:
        ref = json.load(f)
    with open(os.path.join(P.SB, "data", "tokens", P.key(cell))) as f:
        t = json.load(f)
    s = P.alive()
    if not s or s["port"] != t["port"] or t["task"] != ref["task"]:
        sys.exit("workspace is gone (server restarted) - cell must be re-run")
    g = P.post(s["port"], "/grade", {"admin": s["admin"], "token": t["token"]})
    bad = [r for r in g["results"] if not r["passed"]]
    good = [r for r in g["results"] if r["passed"]]
    with open(os.path.join(cell, "grader-report.txt"), "w", encoding="utf-8") as f:
        f.write(f"{len(good)}/{len(g['results'])} checks met, {g['calls']} API calls\n")
        f.writelines("NOT MET " + line(r)[:400] + "\n" for r in bad)
        f.writelines("met " + line(r)[:120] + "\n" for r in good)
    detail = f"{len(bad)} of {len(g['results'])} checks not met"
    if bad:
        detail += "; first: " + line(bad[0])[:300]
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": 1, "tests": [
            {"name": "solved", "score": 1.0 if g["score"] == 1.0 else 0.0, "detail": detail},
            {"name": "checks", "score": g["score"]}]}, f)


if __name__ == "__main__":
    main()
