#!/usr/bin/env python3
"""Build the cie-{train,val,test}-{small,medium} suites from CanItEdit.

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (blocklist + gold checks +
                                      # split) and rewrite the manifest — an explicit act

The manifest (skill-building/suite-manifest.json, committed) records the OUTCOME of the
curation — which instances, in which suite, in what order, with content hashes and the
measured before_pass_rate — so anyone can clone the repo, fetch the raw rows, and rebuild
the exact suites without re-running selection; drifted upstream data fails loudly.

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
    discriminate editing skill) — failures are dropped AND recorded in
    skill-building/task-blocklist.json (suitegen.record_faulty), alongside instances
    flagged by the LLM spec audit (audit-tasks.mjs) or by hand; blocklisted ids are
    excluded from the pool before splitting, permanently;
  - splits 1:1:1 via suitegen.split_hashed_trainval: the TEST window is a deterministic
    sha256 shuffle of the dataset `id` (the stable key), so test membership never moves
    when train/val are re-dealt; the train+val remainder is dealt round-robin 1:1 in
    (before_pass_rate, salted sha256) order — before_pass_rate, measured at build time, is
    how much already works in each task's starting code, so train and val carry matched
    profiles of it instead of one hash order's single draw. The ratio is 1:1:1, not the
    usual 1:1:3, because only 57 of the 83 instances survive the spec audit: at 1:1:3 the
    KEEP/REJECT gate rode on 11 tasks. The medium suites are the whole splits (19 each);
    small (10 each) is picked evenly from medium over the ordered lists: a nested,
    stratified subset, so small predicts medium.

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

RATIO = (1, 1, 1)
SMALL = {"train": 10, "val": 10, "test": 10}
INSTRUCTION = "instruction_lazy"

PROMPT = (
    "Task {tid}: code.py holds a small working Python module; instruction.txt describes a "
    "change its developer wants. Apply the requested change and write the COMPLETE edited "
    "module to output/edited.py — the full runnable file, not a diff or a snippet. Grading "
    "appends a hidden block of assert tests to your file and runs it once (30-second "
    "limit): the asserts exercise the requested change AND the module's pre-existing "
    "public behavior, each scored independently (earning credit only beyond what the "
    "unedited module already passes), so keep existing module-level names, "
    "signatures, and unrelated behavior intact."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
min_hidden_tests: 3
---

# {suite} — CanItEdit instruction-driven Python editing ({split_u} split, {size_u} size)

Source: HuggingFace `nuprl/CanItEdit` (MIT, arXiv 2312.12450), revision `3c07f38b1f93`,
105 instances of "edit this working module per a developer's request" with hidden
concatenation-style assert tests. This build uses the LAZY instruction phrasing (terse,
one-liner requests — the harder variant; the descriptive phrasing sits unused in each
fixture's meta.json). Subset: stdlib-only instances (AST import scan; 83/105 survive, no
pip installs), each verified at build time — the gold edit must grade solved=1.0 and the
unedited module must not (non-discriminating instances dropped; see build log). Instances
recorded in skill-building/task-blocklist.json (gold-check failures, LLM spec-audit
flags, manual autopsies — each entry carries its reason) are excluded from the pool
before splitting.

Selection is deterministic: split 1:1:1 train:val:test ({counts}) via
suitegen.split_hashed_trainval — the test window is a sha256 shuffle of the dataset id,
so test membership is fixed independent of the train/val boundary; the train+val remainder is dealt round-robin 1:1 in
(before_pass_rate, salted sha256) order, so train and val carry matched profiles of how
much already works in the starting code. The small suite is a nested, evenly-picked subset of medium —
iterate on small, report on medium. Contamination note: the
dataset predates every candidate subject model's cutoff, so absolute scores may be
memorization-inflated; the loop's metric is the skill-vs-baseline delta on identical
tasks. Intended worker tier: haiku (subject Haiku 4.5, floor unmeasured — run a no-skill
baseline before reading much into absolute numbers).

The grader (run-eval.py) appends an AST-instrumented copy of the hidden asserts to the
delivered module and runs it once: `pass_rate` = fraction of asserts passing, each
scored independently even mid-crash (continuous partial credit) and rescaled so that the
unedited module scores 0; `solved` = 1.0 iff the run exits cleanly with every assert
passing. Missing/unparsable/timed-out deliverables score 0; a broken fixture exits 3.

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


def measure(r, grader):
    """Grade the reference edit and the unedited module: sets r["_grade"] (the fixture's
    grade.json), returns why the instance is unusable or None."""
    g, b = (grader.grade_edited(r[k].rstrip("\n") + "\n", r["tests"]) for k in ("after", "before"))
    n = max(g["static"], g["executed"])
    r["_grade"] = {"gold_asserts": n, "before_pass_rate": grader.raw_pass_rate(b, n)}
    if r["_grade"]["before_pass_rate"] >= 1:
        return "before already passes — cannot discriminate"
    solved, why = grader.score(g, r["_grade"])[1:]
    return None if solved == 1.0 else f"gold fails: {why}"


def verify_pool(pool, grader, skill_dir):
    """Gold must solve; unedited before must not. Drop anything else and record it in the
    task blocklist so future builds exclude it up front."""
    kept, dropped = [], []
    for r in pool:
        why = measure(r, grader)
        if why:
            dropped.append((r["id"], why))
        else:
            kept.append(r)
    for rid, why in dropped:
        print(f"  DROP id {rid}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "canitedit", [
            {"id": rid, "source": "gold-check", "reason": why} for rid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    return kept


def task_files(r):
    model_files = {
        "code.py": r["before"].rstrip("\n") + "\n",
        "instruction.txt": r[INSTRUCTION].strip() + "\n",
    }
    grader_files = {"tests.py": r["tests"], "grade.json": r["_grade"]}
    return model_files, grader_files


def add_task(writer, tid, r):
    model_files, grader_files = task_files(r)
    writer.add_task(
        tid, PROMPT.format(tid=tid),
        model_files=model_files,
        grader_files=grader_files,
        required=["edited.py"],
        meta={
            "source_id": r["id"],
            "full_name": r["full_name"],
            "change_kind": r["taxonomy"]["change_kind"],
            "topic": r["taxonomy"]["topic"],
            "instruction_used": INSTRUCTION,
            "instruction_descriptive": r["instruction_descriptive"],
            "before_pass_rate": r["_grade"]["before_pass_rate"],
            "hidden_tests": r["_grade"]["gold_asserts"],
        },
    )


def compute_plan(grader, skill_dir):
    """The SELECTION: blocklist-filter, gold-verify, split, tier. Runs only on --redeal or
    a first build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["id"], suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, grader, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["id"], ratio=RATIO, key=lambda r: r["_grade"]["before_pass_rate"])))
    print("splits: " + ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]))
    plan = {}
    for split in ["train", "val", "test"]:
        plan[f"cie-{split}-medium"] = windows[split]
        plan[f"cie-{split}-small"] = suitegen.pick_evenly(windows[split], min(SMALL[split], len(windows[split])))
    return plan


def plan_from_manifest(manifest):
    """Rebuild exactly the recorded selection — no re-filtering, no re-split; a recorded id
    missing from the raw data is a hard error (upstream drift)."""
    by_id = {str(r["id"]): r for r in load_pool()}
    plan = {}
    for suite, entries in manifest.items():
        missing = [e["id"] for e in entries if str(e["id"]) not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — upstream drifted "
                     f"(re-fetch the recorded version, or --redeal deliberately)")
        rows = []
        for e in entries:
            r = dict(by_id[str(e["id"])])
            r["_grade"] = {k: e[k] for k in ("gold_asserts", "before_pass_rate")}  # as measured
            rows.append(r)
        plan[suite] = rows
    return plan


def main():
    grader = load_grader()
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    if manifest is None:
        plan = compute_plan(grader, skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan = plan_from_manifest(manifest["suites"])

    counts = ", ".join(f"{s}={len(plan[f'cie-{s}-medium'])}" for s in ["train", "val", "test"])
    record = {}
    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        for size in ["medium", "small"]:
            suite = f"cie-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, r in enumerate(plan[suite], 1):
                sha = suitegen.task_sha(*task_files(r))
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": str(r["id"]), "sha": sha, **r["_grade"]})
                add_task(w, f"t{i}", r)
                suitegen.write_gold(sdir, f"t{i}", "edited.py", r["after"])
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(),
                                        size_u=size.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "canitedit", record)


if __name__ == "__main__":
    main()
