#!/usr/bin/env python3
"""Smoke-test a suite's grader without running the eval harness.

    python smoke.py <suite-dir> <task-id> [solution-file ...]
    python smoke.py <suite-dir> <task-id> --empty

Builds a throwaway cell dir, places the given file(s) under output/ (a single file is renamed
to the task's first `required` name; multiple files keep their basenames), invokes the suite's
runner exactly as the harness does (from the suite dir, args: task-id cell-cwd result-path),
and prints the result JSON. --empty runs with no deliverable — the grader must score 0, not
crash. Run at least three cases per new suite: known-correct, known-wrong, --empty.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile


def read_runner(suite_dir):
    with open(os.path.join(suite_dir, "suite.md"), encoding="utf-8") as f:
        m = re.search(r"^runner:\s*(\[.*\])\s*$", f.read(), re.M)
    assert m, "no runner: [...] line in suite.md frontmatter"
    return json.loads(m.group(1))


def read_task(suite_dir, task_id):
    with open(os.path.join(suite_dir, "tasks.jsonl"), encoding="utf-8") as f:
        for line in f:
            if line.strip() and json.loads(line)["id"] == task_id:
                return json.loads(line)
    sys.exit(f"task {task_id} not in tasks.jsonl")


def main():
    args = [a for a in sys.argv[1:] if a != "--empty"]
    empty = "--empty" in sys.argv
    if len(args) < 2 or (len(args) == 2) != empty:
        sys.exit(__doc__)
    suite_dir, task_id, files = os.path.abspath(args[0]), args[1], args[2:]

    runner = read_runner(suite_dir)
    task = read_task(suite_dir, task_id)
    cell = tempfile.mkdtemp(prefix=f"smoke-{task_id}-")
    if not empty:
        out = os.path.join(cell, "output")
        os.makedirs(out)
        if len(files) == 1:
            shutil.copyfile(files[0], os.path.join(out, task["required"][0]))
        else:
            for f in files:
                shutil.copyfile(f, os.path.join(out, os.path.basename(f)))

    result_path = os.path.join(cell, "result.json")
    proc = subprocess.run(runner + [task_id, cell, result_path], cwd=suite_dir,
                          capture_output=True, text=True, timeout=1200)
    if proc.returncode != 0 or not os.path.exists(result_path):
        print("GRADER FAILED — exit", proc.returncode)
        print(proc.stdout, proc.stderr, sep="\n")
        sys.exit(1)
    with open(result_path, encoding="utf-8") as f:
        print(f.read())
    shutil.rmtree(cell, ignore_errors=True)


if __name__ == "__main__":
    main()
