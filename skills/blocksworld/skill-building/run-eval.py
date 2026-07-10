#!/usr/bin/env python3
"""Suite grader for the bw-* (blocksworld) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/plan.txt (a Blocksworld plan, one action per
line). The machine-readable instance lives in fixtures/<task-id>/instance.json — a grader
file, never declared as a task input, so the harness never provisions it into the cell.

This is a self-contained STRIPS Blocksworld simulator (the standard 4-operator domain:
pick-up, put-down, stack, unstack, one arm). No VAL, no Fast Downward, no LLM judge — the
plan is executed against the initial state and scored by how much of the goal it achieves.

Grading. Recognized action lines are extracted (surrounding prose / "[PLAN END]" markers are
ignored) and executed in order; execution stops at the first action whose preconditions are
not met. Two scored tests are emitted:

    goal_progress   continuous partial credit: fraction of goal on-relations true in the
                    reached state. Instances are generated so the INITIAL state satisfies
                    ZERO goal conditions, so an empty / useless plan scores 0.
    solved          all-or-nothing: 1.0 iff every extracted action was legal AND every goal
                    on-relation holds at the end.

Missing, empty, or unparseable output scores 0 (never raises). Deterministic. The source of
truth is skill-building/run-eval.py; build-suites.py copies it into every suite dir.
"""

import json
import os
import re
import sys

DELIVERABLE = "plan.txt"

# Action templates. Each line is cleaned (list markers stripped, lowercased, trailing period
# removed) then matched whole against these; a line matching none is ignored, not fatal.
_MARKER = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s*")
_PATTERNS = [
    ("unstack", re.compile(r"^unstack (?:the )?(\w+) block from (?:on top of )?(?:the )?(\w+) block$")),
    ("stack",   re.compile(r"^stack (?:the )?(\w+) block on(?: top of)? (?:the )?(\w+) block$")),
    ("pickup",  re.compile(r"^pick up (?:the )?(\w+) block$")),
    ("putdown", re.compile(r"^put down (?:the )?(\w+) block$")),
]


def extract_actions(text):
    actions = []
    for raw in text.splitlines():
        line = _MARKER.sub("", raw).strip().lower().rstrip(".")
        if not line:
            continue
        for name, pat in _PATTERNS:
            m = pat.match(line)
            if m:
                actions.append((name,) + m.groups())
                break
    return actions


def clear(under, holding, b):
    """b is clear iff it is placed, has nothing on top, and is not in hand."""
    return holding != b and b in under and all(v != b for v in under.values())


def simulate(instance, actions):
    """Execute actions; return (reached_under, violated). Stops at the first illegal action."""
    blocks = set(instance["blocks"])
    under = {}
    for b in instance["init"]["ontable"]:
        under[b] = "table"
    for x, y in instance["init"]["on"]:
        under[x] = y
    holding = None

    for act in actions:
        name = act[0]
        args = act[1:]
        if any(a not in blocks for a in args):
            return under, True  # names a nonexistent block
        if name == "pickup":
            (x,) = args
            if holding is not None or under.get(x) != "table" or not clear(under, holding, x):
                return under, True
            del under[x]
            holding = x
        elif name == "unstack":
            x, y = args
            if holding is not None or under.get(x) != y or not clear(under, holding, x):
                return under, True
            del under[x]
            holding = x
        elif name == "putdown":
            (x,) = args
            if holding != x:
                return under, True
            under[x] = "table"
            holding = None
        elif name == "stack":
            x, y = args
            if holding != x or x == y or not clear(under, holding, y):
                return under, True
            under[x] = y
            holding = None
    return under, False


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(os.path.join("fixtures", task_id, "instance.json"), encoding="utf-8") as f:
        instance = json.load(f)
    goal = [tuple(pair) for pair in instance["goal"]["on"]]
    assert goal, "instance has no goal conditions"

    detail_prefix, actions = None, []
    deliverable = os.path.join(cell_cwd, "output", DELIVERABLE)
    if not os.path.exists(deliverable):
        detail_prefix = "output/%s not found" % DELIVERABLE
    else:
        with open(deliverable, encoding="utf-8", errors="replace") as f:
            actions = extract_actions(f.read())
        if not actions:
            detail_prefix = "no recognizable actions in output/%s" % DELIVERABLE

    under, violated = simulate(instance, actions)
    met = sum(1 for x, y in goal if under.get(x) == y)
    progress = met / len(goal)
    solved = 1.0 if (actions and not violated and met == len(goal)) else 0.0
    summary = detail_prefix or "%d/%d goal conditions met over %d actions%s" % (
        met, len(goal), len(actions), " (illegal action reached)" if violated else "")

    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "goal_progress", "score": round(progress, 6), "detail": summary},
            {"name": "solved", "score": solved, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
