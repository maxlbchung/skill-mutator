#!/usr/bin/env python3
"""Build ab-{train,val,test}-{lite,medium} and ab-{train,val}-large from AutomationBench v1.0.6 (MIT, Zapier).

  python build-suites.py --fetch    clone the pinned commit and install its deps (needs uv)
  python build-suites.py            rebuild from suite-manifest.json
  python build-suites.py --redeal   recompute the selection

v1.0.6 is pinned because later releases cut the public set from ~600 tasks to 30.
Pool: every task exposed by the six domain modules (571); all score 0 untouched.
"""
import json, os, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.dirname(HERE)
REPO = os.path.join(HERE, "data", "AutomationBench")
PY = os.path.join(REPO, ".venv", "bin", "python")
URL, COMMIT = "https://github.com/zapier/AutomationBench", "6d210543b7a046f0f451c828cd2dadef774276eb"
sys.path.insert(0, os.path.join(SKILL, "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))

SIZES = {"medium": {"train": 20, "val": 20, "test": 60}, "lite": {"train": 6, "val": 6, "test": 18}}
# 20 train tasks overfit after two rounds. Large shares no task with medium, so a skill evolved
# on medium can continue on it with fresh evidence and a fresh gate. Test stays ab-test-medium.
LARGE = 40
# For 1-replicate runs: more tasks beat repeats of the same ones. Drawn from the whole split
# window, so it overlaps medium/large of the SAME split only.
XL = {"train": 80, "val": 80, "test": 120}

PROMPT = """{system}

The tools are API calls to the connected business apps, made with `./api` in the current directory:

    ./api search "keywords" [top_k]                          find endpoints (URL, parameters, body)
    ./api fetch METHOD URL [--params JSON] [--body JSON]     call one

Work only through `./api`; the work is judged by the state the apps are left in. {clock} When the work is done, write a one-line summary as the result file below.

{user}"""

# About half the tasks set no workspace time; upstream then falls back to the wall clock, which
# contradicts their data. Never show that value to the agent.
DATED = "The current time in the workspace is {now}; ignore the system clock."
UNDATED = "Ignore the system clock: where the date matters, go by the request and the data."

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
provision: ["python", "provision.py"]
---

# {suite} - business workflows over simulated apps ({SPLIT} split, {SIZE} size)

AutomationBench v1.0.6 public tasks (Zapier, MIT), balanced over six domains: sales, marketing,
operations, support, finance, HR. The agent works through a `./api` client against an in-memory
workspace held by skill-building/worldserver.py. The final workspace state is graded: `solved` is
the upstream strict pass, `checks` is the share of the task's checks met. Checks that already hold
at the start count only if the agent breaks them. Splits are disjoint, 1:1:3; lite nests in medium,
large (train/val only) shares no task with medium, xl is a fresh draw from the same split.

Agents with a shell can read the disk, so run with SKILL_EVAL_CLAUDE_BIN=agents/isolated-claude.sh.
"""


def fetch():
    if not os.path.isdir(REPO):
        subprocess.run(["git", "clone", "-q", URL, REPO], check=True)
    subprocess.run(["git", "-C", REPO, "checkout", "-q", COMMIT], check=True)
    subprocess.run(["uv", "sync", "-q"], cwd=REPO, check=True)


def main():
    if "--fetch" in sys.argv:
        fetch()
    if os.path.realpath(sys.prefix) != os.path.realpath(os.path.join(REPO, ".venv")):
        os.execv(PY, [PY, os.path.abspath(__file__), *[a for a in sys.argv[1:] if a != "--fetch"]])
    sys.path.insert(0, HERE)
    import bench, suitegen
    from automationbench.rubric import partial_credit

    pool = {t["task"]: (d, t) for d in bench.DOMAINS for t in bench.tasks(d)}
    manifest = None if "--redeal" in sys.argv else suitegen.load_manifest(SKILL)
    if manifest:
        plan = {s: [e["id"] for e in es] for s, es in manifest["suites"].items()}
    else:
        ids = suitegen.apply_blocklist(sorted(pool), lambda i: i, suitegen.load_blocklist(SKILL))
        wins = suitegen.split_hashed_trainval(ids, id_of=lambda i: i, key=lambda i: pool[i][0])
        plan = {}
        for split, win in zip(("train", "val", "test"), wins):
            def deal(src, n):
                q, r = divmod(n, len(bench.DOMAINS))
                return [i for k, d in enumerate(bench.DOMAINS)
                        for i in suitegen.pick_evenly([i for i in src if pool[i][0] == d], q + (k < r))]
            medium = deal(win, SIZES["medium"][split])
            plan[f"ab-{split}-medium"] = medium
            plan[f"ab-{split}-lite"] = deal(medium, SIZES["lite"][split])
            if split != "test":
                plan[f"ab-{split}-large"] = deal([i for i in win if i not in medium], LARGE)
            plan[f"ab-{split}-xl"] = deal(win, XL[split])

    record = {}
    for suite, ids in plan.items():
        _, split, size = suite.split("-")
        sdir = os.path.join(SKILL, "eval", suite)
        w = suitegen.SuiteWriter(sdir)
        record[suite] = []
        for n, i in enumerate(ids, 1):
            domain, task = pool[i]
            st = bench.init(task)
            assert partial_credit(st) == 0, f"{i} scores without any work"
            system, user = [m["content"] for m in task["prompt"]]
            now = (st["initial_state"].get("meta") or {}).get("current_time")
            clock = DATED.format(now=now) if now else UNDATED
            prompt = PROMPT.format(system=system, user=user, clock=clock)
            ref = {"ref.json": {"task": i, "domain": domain}}
            sha = suitegen.task_sha({"prompt": prompt}, {"state": st["initial_state"], "checks": st["info"]["assertions"]})
            if manifest:
                suitegen.check_manifest_entry(suite, f"t{n}", manifest["suites"][suite][n - 1], sha)
            record[suite].append({"id": i, "sha": sha})
            w.add_task(f"t{n}", prompt, {}, ref, ["summary.txt"], meta={"id": i})
        w.finish()
        for f in ("run-eval.py", "provision.py"):
            shutil.copyfile(os.path.join(HERE, f), os.path.join(sdir, f))
        with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(SUITE_MD.format(suite=suite, split=split, SPLIT=split.upper(), SIZE=size.upper()))
    if not manifest:
        suitegen.write_manifest(SKILL, "automationbench", record)


if __name__ == "__main__":
    main()
