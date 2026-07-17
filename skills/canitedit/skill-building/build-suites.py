#!/usr/bin/env python3
"""Build the cie-{train,val,test}-{small,medium} suites from CanItEdit.

    python build-suites.py            # rebuild all six suites (includes gold/before checks)

Source: HuggingFace nuprl/CanItEdit (MIT, arXiv 2312.12450), revision
3c07f38b1f9385f3214fcea94d4664c79df0d36a (2024-03-19). Raw rows are fetched from the
datasets-server API and stored in data/ (gitignored):

    curl -s "https://datasets-server.huggingface.co/rows?dataset=nuprl%2FCanItEdit&config=default&split=test&offset=0&length=100"   -o data/rows-0.json
    curl -s "https://datasets-server.huggingface.co/rows?dataset=nuprl%2FCanItEdit&config=default&split=test&offset=100&length=100" -o data/rows-100.json

105 instances of instruction-driven Python editing: a working module (`before`), two
instruction phrasings, a gold edit (`after`), and a concatenation-style block of plain
asserts (`tests`). This build:

  - uses `instruction_lazy` (the terse phrasing — the harder, more realistic variant;
    `instruction_descriptive` is kept in each fixture's meta.json for analysis);
  - filters to STDLIB-ONLY instances (AST import scan over before+after+tests) so one
    grader runs everywhere with no pip installs — 83 of 105 survive (numpy/pandas/torch/
    sklearn/scipy/z3/autograd/vllm/flask instances dropped);
  - VERIFIES every pooled instance with the real grader: the gold `after` must score
    solved=1.0 and the unedited `before` must NOT (a before that already passes can't
    discriminate editing skill) — failures are dropped and reported;
  - splits 2:1:7 via suitegen.split_hashed_trainval: the TEST window is a deterministic
    sha256 shuffle of the dataset `id` (the stable key) cut exactly as split_hashed cuts
    it, so test membership never moves when train/val are re-cut; the train+val
    remainder is dealt round-robin 2:1 in (before_pass_rate, salted sha256) order —
    before_pass_rate, measured at build time, IS each task's score floor, so train and
    val carry matched floor profiles instead of one hash order's single draw (the
    previous cut landed val's mean floor 0.13 below train's). Pool ≈83 < the medium
    tier's 100 total, so the medium suites are the whole splits (≈17/8/58) —
    proportional scale-down, ratio kept. Small (10/5/35) is picked evenly from medium
    over the floor-ordered lists: a nested, floor-stratified subset, so small predicts
    medium.

Contamination: the dataset has been public since Dec 2023 — before every candidate
subject model's cutoff — so absolute scores may be inflated by memorization and the
test split is NOT post-cutoff (no chronology exists to make it so). The loop's metric
is the skill-induced DELTA on identical tasks, which memorization shifts for skill and
baseline alike.

The whole eval/ tree is rebuildable from this script alone (fixtures, suite.md prose,
and the grader copied from skill-building/run-eval.py — the source of truth).
"""

import importlib.util
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

RATIO = (2, 1, 7)
SMALL = {"train": 10, "val": 5, "test": 35}
INSTRUCTION = "instruction_lazy"

PROMPT = (
    "Task {tid}: code.py holds a small working Python module; instruction.txt describes a "
    "change its developer wants. Apply the requested change and write the COMPLETE edited "
    "module to output/edited.py — the full runnable file, not a diff or a snippet. Grading "
    "appends a hidden block of assert tests to your file and runs it once (30-second "
    "limit): the asserts exercise the requested change AND the module's pre-existing "
    "public behavior, each scored independently, so keep existing module-level names, "
    "signatures, and unrelated behavior intact."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — CanItEdit instruction-driven Python editing ({split_u} split, {size_u} size)

Source: HuggingFace `nuprl/CanItEdit` (MIT, arXiv 2312.12450), revision `3c07f38b1f93`,
105 instances of "edit this working module per a developer's request" with hidden
concatenation-style assert tests. This build uses the LAZY instruction phrasing (terse,
one-liner requests — the harder variant; the descriptive phrasing sits unused in each
fixture's meta.json). Subset: stdlib-only instances (AST import scan; 83/105 survive, no
pip installs), each verified at build time — the gold edit must grade solved=1.0 and the
unedited module must not (non-discriminating instances dropped; see build log).

Selection is deterministic: split 2:1:7 train:val:test ({counts}) via
suitegen.split_hashed_trainval — the test window is a sha256 shuffle of the dataset id,
cut exactly as split_hashed cuts it, so test membership is fixed independent of the
train/val boundary; the train+val remainder is dealt round-robin 2:1 in
(before_pass_rate, salted sha256) order, so train and val carry matched score-floor
profiles (before_pass_rate is the unedited module's measured pass rate — the floor a
no-op submission scores). The small suite is a nested, evenly-picked subset of medium —
iterate on small, report on medium. Contamination note: the
dataset predates every candidate subject model's cutoff, so absolute scores may be
memorization-inflated; the loop's metric is the skill-vs-baseline delta on identical
tasks. Intended worker tier: haiku (subject Haiku 4.5, floor unmeasured — run a no-skill
baseline before reading much into absolute numbers).

The grader (run-eval.py) appends an AST-instrumented copy of the hidden asserts to the
delivered module and runs it once: `pass_rate` = fraction of asserts passing, each
scored independently even mid-crash (continuous partial credit); `solved` = 1.0 iff the
run exits cleanly with every assert passing. Missing/unparsable/timed-out deliverables
score 0.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("cie_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def load_pool():
    rows = []
    for fname in sorted(os.listdir(DATA)):
        if not (fname.startswith("rows-") and fname.endswith(".json")):
            continue
        with open(os.path.join(DATA, fname), encoding="utf-8") as f:
            rows += [r["row"] for r in json.load(f)["rows"]]
    if not rows:
        sys.exit("no data/rows-*.json found — fetch them (see header)")

    import ast
    stdlib = set(sys.stdlib_module_names)

    def mods(code):
        out = set()
        for n in ast.walk(ast.parse(code)):
            if isinstance(n, ast.Import):
                out |= {a.name.split(".")[0] for a in n.names}
            elif isinstance(n, ast.ImportFrom) and n.module and n.level == 0:
                out.add(n.module.split(".")[0])
        return out

    pool = [r for r in rows
            if all(m in stdlib or m == "__future__"
                   for m in mods(r["before"]) | mods(r["after"]) | mods(r["tests"]))]
    print(f"stdlib filter: {len(pool)}/{len(rows)} instances kept")
    pool.sort(key=lambda r: int(r["id"]))
    return pool


def verify_pool(pool, grader):
    """Gold must solve; unedited before must not. Drop and report anything else."""
    kept, dropped = [], []
    for r in pool:
        g = grader.score(grader.grade_edited(r["after"], r["tests"]))
        b = grader.score(grader.grade_edited(r["before"], r["tests"]))
        if g[1] != 1.0:
            dropped.append((r["id"], f"gold fails: {g[2]}"))
        elif b[1] == 1.0:
            dropped.append((r["id"], "before already passes — cannot discriminate"))
        else:
            r["_before_pass_rate"] = round(b[0], 3)
            kept.append(r)
    for rid, why in dropped:
        print(f"  DROP id {rid}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped")
    return kept


def add_task(writer, tid, r):
    writer.add_task(
        tid, PROMPT.format(tid=tid),
        model_files={
            "code.py": r["before"].rstrip("\n") + "\n",
            "instruction.txt": r[INSTRUCTION].strip() + "\n",
        },
        grader_files={"tests.py": r["tests"]},
        required=["edited.py"],
        meta={
            "source_id": r["id"],
            "full_name": r["full_name"],
            "change_kind": r["taxonomy"]["change_kind"],
            "topic": r["taxonomy"]["topic"],
            "instruction_used": INSTRUCTION,
            "instruction_descriptive": r["instruction_descriptive"],
            "before_pass_rate": r["_before_pass_rate"],
        },
    )


def main():
    grader = load_grader()
    pool = verify_pool(load_pool(), grader)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["id"], ratio=RATIO, key=lambda r: r["_before_pass_rate"])))
    counts = ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"])
    print(f"splits: {counts}")

    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        medium = windows[split]
        small = suitegen.pick_evenly(medium, min(SMALL[split], len(medium)))
        for size, chosen in [("medium", medium), ("small", small)]:
            suite = f"cie-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            for i, r in enumerate(chosen, 1):
                add_task(w, f"t{i}", r)
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(),
                                        size_u=size.upper(), counts=counts))


if __name__ == "__main__":
    main()
