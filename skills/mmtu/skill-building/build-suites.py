#!/usr/bin/env python3
"""Build the mmtu-{train,val,test}-{lite,medium} suites from MMTU.

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (filters + sanity checks +
                                      # blocklist + split + deal) and rewrite the manifest

Source: HuggingFace MMTU-benchmark/MMTU (MIT, arXiv 2506.05587, NeurIPS 2025),
revision 7f402118f7706399b6d98c4fcb4a860272fbcfb3 (2025-10-27). Single parquet, 28,136
rows x {prompt, metadata, task, dataset}; each prompt is fully self-contained (the
serialized table(s), the instruction, and the required answer-JSON shape). Fetched to
data/ (gitignored):

    curl -sL "https://huggingface.co/datasets/MMTU-benchmark/MMTU/resolve/7f402118f7706399b6d98c4fcb4a860272fbcfb3/data/train-00000-of-00001.parquet" \
         -o data/train-00000-of-00001.parquet

TASK-TYPE SELECTION (uniform subset: ONE grader — the leaf-match run-eval.py — must
score every dealt instance identically; the source repo github.com/MMTU-Benchmark/MMTU
evaluators/ decided each verdict). KEPT, 6 of 25 task types, all graded in the source
repo by deterministic exact match on a structured JSON answer that the row's metadata
carries verbatim:

  - Table-Locate-by-Row-Col     {"cell": v}                exact/float match
  - Table-needle-in-a-haystack  {"row": i, "column": name} exact match, both in metadata
  - header-value-matching       {"column_headers": [...]}  positional per-index credit
                                                           (maps 1:1 to list leaves)
  - Data-Imputation             {"value": s}               exact match
  - List-to-table               {"table": "r||c\\n..."}     exact match per "||"-row
                                                           (multi-line leaf split)
  - Formula-prediction-context  {"formula": "=..."}        exact match after "$" strip

DROPPED, 19, and why:
  - Entity-Matching, Table-Fact-Verification — binary choice (match/non-match,
    ENTAILED/REFUTED): multiple-choice, invites guessing, no procedure signal.
  - Cell-entity-annotation — any-of matching over several acceptable DBpedia entities
    plus external DBpedia knowledge; Column-type-annotation, Columns-property-anotation
    — DBpedia ontology/property knowledge not in the fixture (unfair) and the dataset
    ships an "okay_annotation" any-of hierarchy (fuzzy).
  - Arithmetic-Relationship, String-Relationship, Functional-Dependency, Error-Detect,
    equi-join-detect, Schema-Matching, semantic-join — graded as set precision/recall
    (order-insensitive, candidate-filtered) in the source repo: not leaf-exact, a
    different grader family.
  - NL2SQL — graded by executing SQL against sqlite databases NOT in the HF dump; also
    includes Spider, already covered by skills/spider.
  - Table-QA — source grading is fuzzy numeric normalization (%, $, /100, round-2,
    several accept paths); its WikiQA slice is WTQ-shaped besides (skills/
    wikitablequestions was retired for gold-quality reasons — not re-imported here).
  - Data-transform-pbe (+python), Data-transform-reshape, Transform-by-input-output-
    table, Transform-by-output-target-schema — graded by executing/interpreting
    transformation programs or operator dicts with alternative labels: execution-family.
  - semantic-transform — positional list (mappable) but the mapping is world-knowledge
    by design (SEMA-join) and the pool is tiny (131); dropped for fairness uniformity.

WikiTableQuestions overlap: none of the kept types derive from WTQ (the only WTQ-shaped
slice, Table-QA/WikiQA, is dropped with its task type).

Instance filters (uniform-subset, applied before splitting):
  - prompt <= 49,152 bytes (bounds context cost; the locate/needle types are synthetic
    long-context stress tables up to 274 KB — the cap keeps their median band, ~540 of
    ~1000 each, and trims Data-Imputation's 500 KB tail);
  - Data-Imputation: gold label must be a non-empty non-"nan" string (146 of 1,971 rows
    ship label "nan" — a systematic gold defect, filtered as a class, not blocklisted);
  - per-instance sanity (redeal-time; failures -> task-blocklist.json via
    suitegen.record_faulty): the needle value/column must appear in the prompt, gold
    headers must appear in the prompt, "[MISSING]" must be present, List-to-table gold
    must reproduce the input lines cell-for-cell, formulas must start with "=";
  - grader self-check (redeal-time, per dealt instance): the gold answer object must
    leaf-match expected.json exactly under the real grader's normalization.

Deal: stable id = "<task>/<dataset>/<test_case>" (unique across all 28,136 rows).
suitegen.split_hashed_trainval over the filtered pool with key = task type, so the test
window is the standard sha256 cut (membership fixed) and train/val carry matched
task-type profiles. Within each split, per-type quotas mix all six types into every
suite: medium 20/20/60 -> {4,4,3,3,3,3}/{4,4,3,3,3,3}/{10 each} (remainder to the first
types in sorted order); lite 6/6/18 -> exactly 1/1/3 per type, picked evenly from the
medium picks per type (lite NESTS inside medium). Contamination: MMTU sources predate
2025 and are public on GitHub/HF; the loop's metric is the skill-vs-baseline delta on
identical tasks.
"""

import importlib.util
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data", "train-00000-of-00001.parquet")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

KEEP = [
    "Data-Imputation",
    "Formula-prediction-context",
    "List-to-table",
    "Table-Locate-by-Row-Col",
    "Table-needle-in-a-haystack",
    "header-value-matching",
]
PROMPT_CAP = 49_152
RATIO = (1, 1, 3)
MEDIUM = {"train": 20, "val": 20, "test": 60}
LITE = {"train": 6, "val": 6, "test": 18}

PROMPT = (
    "Task {tid}: task.md is a fully self-contained table task — it holds the table(s), "
    "the instruction, and the exact JSON object shape required for the answer. Solve it "
    "and write that single JSON object (the same keys task.md specifies) to "
    "output/answer.json. Grading compares your object to a hidden key field-by-field "
    "after normalization (case, surrounding whitespace, $ signs, numeric equivalence; "
    "multi-line string values are compared line-by-line) — values must otherwise match "
    "exactly, there is no partial credit within a field, and a missing or malformed "
    "file scores 0."
)

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
---

# {suite} — MMTU mixed table-reasoning tasks ({SPLIT} split, {SIZE} tier)

Source: HuggingFace `MMTU-benchmark/MMTU` (MIT, arXiv 2506.05587, NeurIPS 2025),
revision `7f402118f770`, 28,136 self-contained table-task prompts across 25 task types.
This build keeps the 6 task types the source repo grades by deterministic exact match
on a structured JSON answer carried in each row's metadata — Table-Locate-by-Row-Col,
Table-needle-in-a-haystack, header-value-matching, Data-Imputation, List-to-table,
Formula-prediction-context — and drops the rest (binary-choice, LLM-unfriendly DBpedia
knowledge, set-P/R grading, SQL/program execution, fuzzy numeric matching; the WTQ-shaped
Table-QA/WikiQA slice goes with its type). Full rationale: skill-building/build-suites.py.

Uniform filters: prompt <= 48 KB; Data-Imputation rows with gold label "nan" excluded as
a class. Per-instance sanity failures and LLM-audit flags live in
skill-building/task-blocklist.json and are excluded before splitting. Selection is
deterministic (no RNG): stable id = task/dataset/test_case, split 1:1:3 via
suitegen.split_hashed_trainval with task type as the covariate (test membership is the
standard sha256 cut; train and val carry matched type profiles), then per-type quotas
mix all six types into every suite ({counts}; lite picks 1/1/3 per type evenly from the
medium picks, so lite NESTS inside medium — iterate on lite, report on medium).

The grader (run-eval.py, one grader for all types) flattens the delivered
output/answer.json and the hidden expected.json to leaves (dict keys + list indices;
multi-line strings split per line) and compares after normalization (case, whitespace,
"$", "||" cell trimming, numeric equivalence). Tests: `leaf_accuracy` = matched
expected leaves / total (continuous partial credit — multi-leaf types: header lists,
row/column pairs, table rows); `solved` = all leaves matched. Missing/malformed output
scores 0.

Contamination: all MMTU sources are public pre-2025 datasets — absolute scores may be
memorization-inflated; the loop's metric is the skill-vs-baseline delta on identical
tasks. Intended worker tier: haiku (floor unmeasured — pilot a lite baseline before a
long run; the long-context locate/needle types are the expected headroom).

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("mmtu_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def stable_id(r):
    return f"{r['task']}/{r['dataset']}/{r['test_case']}"


def expected_answer(r):
    md = r["md"]
    t = r["task"]
    if t == "Table-Locate-by-Row-Col":
        return {"cell": md["needle_value"]}
    if t == "Table-needle-in-a-haystack":
        return {"row": md["needle_row_idx"], "column": md["needle_col_name"]}
    if t == "header-value-matching":
        return {"column_headers": list(md["label"])}
    if t == "Data-Imputation":
        return {"value": md["label"]}
    if t == "List-to-table":
        return {"table": md["label"]}
    if t == "Formula-prediction-context":
        return {"formula": md["formula"]}
    raise ValueError(f"unexpected task type {t}")


def sanity_error(r):
    """Per-instance gold defect check (None = fine). Verified rates on this revision:
    0 failures across all six types after the class filters above."""
    md, t, p = r["md"], r["task"], r["prompt"]
    if t == "Table-Locate-by-Row-Col":
        if str(md["needle_value"]) not in p:
            return "needle value not in prompt table"
    elif t == "Table-needle-in-a-haystack":
        if str(md["needle_value"]) not in p or str(md["needle_col_name"]) not in p:
            return "needle value or column name not in prompt table"
    elif t == "header-value-matching":
        lab = md["label"]
        if not (isinstance(lab, list) and lab and all(str(h) in p for h in lab)):
            return "gold header missing from candidate list"
    elif t == "Data-Imputation":
        if "[MISSING]" not in p:
            return "no [MISSING] marker in prompt"
    elif t == "List-to-table":
        lab = md["label"]
        squash = lambda s: re.sub(r"\s+", " ", s).strip()
        if not (isinstance(lab, str) and "||" in lab
                and squash(lab.replace("||", " ")) in squash(p)):
            return "gold table rows do not reproduce the input lines"
    elif t == "Formula-prediction-context":
        lab = md["formula"]
        if not (isinstance(lab, str) and lab.strip().startswith("=") and "[Target Cell]" in p):
            return "gold formula malformed or target cell not masked"
    return None


def load_pool():
    import pandas as pd
    df = pd.read_parquet(DATA)
    rows, seen = [], set()
    counts = {}
    for _, row in df[df["task"].isin(KEEP)].iterrows():
        md = json.loads(row["metadata"])
        r = {"task": row["task"], "dataset": row["dataset"],
             "test_case": str(md["test_case"]), "prompt": row["prompt"], "md": md}
        if len(r["prompt"].encode("utf-8")) > PROMPT_CAP:
            continue
        if r["task"] == "Data-Imputation":
            lab = md["label"]
            if not (isinstance(lab, str) and lab.strip() and lab.strip().lower() != "nan"):
                continue
        sid = stable_id(r)
        assert sid not in seen, f"duplicate stable id {sid}"
        seen.add(sid)
        rows.append(r)
        counts[r["task"]] = counts.get(r["task"], 0) + 1
    rows.sort(key=stable_id)
    print("pool after filters: %d  %s" % (len(rows), counts))
    return rows


def verify_pool(pool, skill_dir):
    dropped = [(stable_id(r), why) for r in pool if (why := sanity_error(r))]
    for sid, why in dropped:
        print(f"  DROP {sid}: {why}")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "mmtu", [
            {"id": sid, "source": "gold-check", "reason": why} for sid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    bad = {sid for sid, _ in dropped}
    return [r for r in pool if stable_id(r) not in bad]


def quotas(total, types):
    base, rem = divmod(total, len(types))
    return {t: base + (1 if i < rem else 0) for i, t in enumerate(types)}


def deal(window, split, tier_counts, from_medium=None):
    """Pick per-type quotas from a split window (or, for lite, from the medium picks so
    lite nests). Window order is (task, salted-hash) — pick_evenly within each type."""
    q = quotas(tier_counts[split], KEEP)
    chosen = []
    for t in KEEP:
        bucket = [r for r in (from_medium or window) if r["task"] == t]
        assert len(bucket) >= q[t], f"{split}: type {t} has {len(bucket)} < quota {q[t]}"
        chosen += suitegen.pick_evenly(bucket, q[t])
    return chosen


def task_files(r):
    return {"task.md": r["prompt"]}, {"expected.json": expected_answer(r)}


def gold_selfcheck(grader, r):
    """The gold answer object must fully leaf-match expected.json under the real
    grader's normalization (catches grader/label pathologies per dealt instance)."""
    exp = dict(grader.leaves(json.loads(json.dumps(expected_answer(r)))))
    gold = dict(grader.leaves(expected_answer(r)))
    return exp and all(k in gold and gold[k] == v for k, v in exp.items())


def compute_plan(skill_dir, grader):
    pool = suitegen.apply_blocklist(load_pool(), stable_id, suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=stable_id, ratio=RATIO, key=lambda r: r["task"])))
    print("splits: " + ", ".join(f"{s}={len(windows[s])}" for s in windows))
    plan = {}
    for split in ["train", "val", "test"]:
        medium = deal(windows[split], split, MEDIUM)
        lite = deal(None, split, LITE, from_medium=medium)
        plan[f"mmtu-{split}-medium"] = medium
        plan[f"mmtu-{split}-lite"] = lite
        for r in medium:
            assert gold_selfcheck(grader, r), f"gold self-check failed: {stable_id(r)}"
    return plan


def plan_from_manifest(manifest):
    by_id = {stable_id(r): r for r in load_pool()}
    plan = {}
    for suite, entries in manifest["suites"].items():
        missing = [e["id"] for e in entries if e["id"] not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — upstream drifted "
                     f"(re-fetch the recorded revision, or --redeal deliberately)")
        plan[suite] = [by_id[e["id"]] for e in entries]
    return plan


def main():
    grader = load_grader()
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    if manifest is None:
        plan = compute_plan(skill_dir, grader)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan = plan_from_manifest(manifest)

    counts = ", ".join(f"{s}={len(plan[f'mmtu-{s}-medium'])}" for s in ["train", "val", "test"])
    record = {}
    for split in ["train", "val", "test"]:
        for size in ["medium", "lite"]:
            suite = f"mmtu-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, r in enumerate(plan[suite], 1):
                model_files, grader_files = task_files(r)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": stable_id(r), "sha": sha})
                w.add_task(
                    f"t{i}", PROMPT.format(tid=f"t{i}"),
                    model_files=model_files,
                    grader_files=grader_files,
                    required=["answer.json"],
                    meta={"task_type": r["task"], "dataset": r["dataset"],
                          "test_case": r["test_case"],
                          "prompt_bytes": len(r["prompt"].encode("utf-8"))},
                )
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split=split, SPLIT=split.upper(),
                                        SIZE=size.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "mmtu", record)


if __name__ == "__main__":
    main()
