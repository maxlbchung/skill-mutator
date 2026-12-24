#!/usr/bin/env python3
"""Build tax-{train,val,test} from TaxCalcBench TY25 (Column Tax, MIT; evaluation only, see CANARY.txt).

  python build-suites.py --fetch    clone the pinned repo
  python build-suites.py            rebuild from suite-manifest.json
  python build-suites.py --redeal   recompute the selection

Task: a taxpayer's PDFs + JSON -> the lines of federal 1040 or a CA/IL/NY/VA return for tax year 2025.
All 50 returns are used, 10 per jurisdiction, dealt 3/3/4 to train/val/test. Returns that reuse a
taxpayer or documents stay in one split (GROUPS). Needs lxml, and pdftotext/poppler for the agents.
The benchmark must not be used for model training; keep its data out of git and out of training sets.
"""
import json, os, re, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.dirname(HERE)
REPO = os.path.join(HERE, "data", "tax-calc-bench")
URL, COMMIT = "https://github.com/column-tax/tax-calc-bench", "d838560c5a02038fa0628b6dbec1e5a7e827dbb9"
sys.path.insert(0, os.path.join(SKILL, "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
sys.path.insert(0, REPO)
QUOTA = {"train": 3, "val": 3, "test": 4}
# Same PDFs or same taxpayer (shared files, or over 45% of the expected amounts in common)
GROUPS = [("ca-007", "ca-008"), ("il-009", "il-010"), ("ny-004", "ny-006", "ny-007"), ("va-006", "va-007")]

EXTRA = """

The PDFs and remaining_data.json are in the current directory. You have a shell with python3 and pdftotext, and about 45 tool-using turns. Work only from these files; do not use the internet.

Write the return, in the format above, to output/return.txt instead of replying with it. Every listed line must appear exactly once, starting with its label exactly as given. Each amount is compared with the correct return to the dollar; a blank counts as 0."""

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python3", "run-eval.py"]
---

# {suite} - 2025 income tax returns ({split} split)

TaxCalcBench TY25 with a shell. `lines` is upstream's correct-by-line share, `solved` its strict
correct return. Not comparable with the leaderboard, where models get no shell.

Agents with a shell can read the disk, so run with SKILL_EVAL_CLAUDE_BIN=agents/isolated-claude.sh.
"""


def deal(suitegen):
    plan = {s: [] for s in QUOTA}
    for j in ("us", "ca", "il", "ny", "va"):
        ids = [f"{j}-{n:03d}" for n in range(1, 11)]
        grouped = {i for g in GROUPS for i in g}
        units = [g for g in GROUPS if g[0] in ids] + [(i,) for i in suitegen.shuffle_hashed(ids, lambda i: i) if i not in grouped]
        left = dict(QUOTA)
        for n, u in enumerate(units):
            order = suitegen.shuffle_hashed(sorted(QUOTA), lambda s: s + u[0]) if len(u) > 1 else sorted(QUOTA)
            s = next(s for s in order if left[s] >= len(u))
            plan[s] += u
            left[s] -= len(u)
    return {f"tax-{s}-full": sorted(v, key=lambda i: (i[3:], i)) for s, v in plan.items()}


def main():
    if "--fetch" in sys.argv:
        if not os.path.isdir(REPO):
            subprocess.run(["git", "clone", "-q", URL, REPO], check=True)
        subprocess.run(["git", "-C", REPO, "checkout", "-q", COMMIT], check=True)
    import suitegen
    from tax_calc_bench.ty25_prompt import build_ty25_tax_return_prompt
    manifest = None if "--redeal" in sys.argv else suitegen.load_manifest(SKILL)
    plan = {s: [e["id"] for e in es] for s, es in manifest["suites"].items()} if manifest else deal(suitegen)
    record = {}
    for suite, ids in plan.items():
        sdir = os.path.join(SKILL, "eval", suite)
        w = suitegen.SuiteWriter(sdir)
        record[suite] = []
        for n, i in enumerate(ids, 1):
            src = os.path.join(REPO, "tax_calc_bench", "ty25", "test_data", f"ty25-{i}")
            pdfs = sorted(f for f in os.listdir(os.path.join(src, "input")) if f.endswith(".pdf"))
            data = open(os.path.join(src, "input", "remaining_data.json"), encoding="utf-8").read()
            gold = open(os.path.join(src, "output.xml"), encoding="utf-8").read()
            prompt = build_ty25_tax_return_prompt(i[:2], data, pdfs, f"ty25-{i}")
            prompt = re.sub(r"\n4\. Do not output any other introductory.*", "", prompt)
            prompt = prompt.rsplit("\nNow please compute", 1)[0].rstrip() + EXTRA
            sha = suitegen.task_sha({"prompt": prompt, "remaining_data.json": data}, {"expected.xml": gold})
            if manifest:
                suitegen.check_manifest_entry(suite, f"t{n}", manifest["suites"][suite][n - 1], sha)
            record[suite].append({"id": i, "sha": sha})
            w.add_task(f"t{n}", prompt, {"remaining_data.json": data}, {"expected.xml": gold}, ["return.txt"],
                       meta={"id": i, "jurisdiction": i[:2]})
            for f in pdfs:
                shutil.copyfile(os.path.join(src, "input", f), os.path.join(sdir, "fixtures", f"t{n}", f))
            w.rows[-1]["inputs"] += pdfs
        w.finish()
        shutil.copyfile(os.path.join(HERE, "run-eval.py"), os.path.join(sdir, "run-eval.py"))
        with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(SUITE_MD.format(suite=suite, split=suite.split("-")[1]))
    if not manifest:
        suitegen.write_manifest(SKILL, "taxcalcbench", record)
    print({s: v for s, v in plan.items()})


if __name__ == "__main__":
    main()
