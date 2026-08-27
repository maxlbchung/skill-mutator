#!/usr/bin/env python3
"""Build the trc-{train,val,test}-{lite,medium} suites from TraceEval.

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (blocklist + filters + split)
                                      # and rewrite the manifest — an explicit act

Source: github.com/yikun-li/TraceEva (paper arXiv 2605.11006; code Apache-2.0, data
CC-BY 4.0), fetched 2026-08-11 @ HEAD. Raw downloads live in data/ (gitignored):

    curl -sL -o data/traceeval.zip  https://raw.githubusercontent.com/yikun-li/TraceEva/HEAD/data/traceeval.zip
    curl -sL -o data/test_ids.json  https://raw.githubusercontent.com/yikun-li/TraceEva/HEAD/data/traceeval_split/test_ids.json

TraceEval: 10,583 small real-world programs (Python/JavaScript/Java) each paired with a
tracer-witnessed runtime call graph (callgraph.json, {caller: [callees]}). The task is to
predict that call graph from source; the metric is edge-level F1. This build:

  - draws ONLY from the benchmark's held-out TEST split (test_ids.json): the train split
    is published with GPT-5.4-synthesized reasoning traces intended for fine-tuning, so
    future subject models may literally have trained on it;
  - filters to the uniform single-file subset — programs whose files are exactly
    {main.py|main.js, callgraph.json, README.md?} — dropping Java (nested package trees,
    a different fixture shape) and a handful of multi-file/junk-file outliers; every
    surviving program is < 80 lines and < 5 KB;
  - requires >= MIN_EDGES normalized ground-truth edges (post stdlib-drop/init-collapse,
    computed with the same vendored normalize_edges the grader uses) so every task has a
    continuous gradient and an empty submission can never score 1.0;
  - drops JS programs that assign ANONYMOUS functions to object members
    (`x.y = function(...)`, mostly prototype methods): the tracer cannot name such
    frames, so their calls silently vanish from the ground truth (e.g.
    javascript-state-machine_0001's record/replay/format chain) — an agent predicting
    those real edges would be punished for being right, and the blind spot is
    inconsistent enough that no prompt disclosure could make it fair (85/649 dropped);
  - splits by SOURCE REPO, not program: program ids are <repo>_<nnnn> and sibling
    programs from one repo share code style (the benchmark's own canonical split is also
    repo-level) — suitegen.split_hashed over per-language repo lists at 1:1:3, then each
    window's programs are ordered by (normalized edge count, id) and tier counts are
    pick_evenly'd from that order, so every tier is difficulty-stratified;
  - is language-balanced by construction: each split quota is met half from Python, half
    from JavaScript (medium 10/10/30 per language = 20/20/60 total; lite 3/3/9 per
    language = 6/6/18 total, picked evenly from medium so lite nests inside medium).

No gold check runs here: the ground truth is already mechanically execution-witnessed
upstream (the paper's deterministic-replay tracer regression), and grading the shipped
answer against itself is a tautology. Faulty instances found by the LLM spec audit
(audit-tasks.mjs) or by hand go in skill-building/task-blocklist.json and are excluded
from the pool before splitting.

The whole eval/ tree is rebuildable from this script alone (fixtures, suite.md prose, and
the grader pair run-eval.py + normalize_edges.py copied from skill-building/ — the source
of truth).
"""

import importlib.util
import json
import os
import re
import shutil
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_FILES = ["run-eval.py", "normalize_edges.py"]

RATIO = (1, 1, 3)
LANGS = [("python", "main.py"), ("javascript", "main.js")]
# Per-LANGUAGE tier counts; totals are twice these (medium 20/20/60, lite 6/6/18).
MEDIUM = {"train": 10, "val": 10, "test": 30}
LITE = {"train": 3, "val": 3, "test": 9}
MIN_EDGES = 2
# Anonymous function assigned to a member: invisible to the JS tracer (see header).
JS_ANON_MEMBER = re.compile(r"\.\w+\s*=\s*(?:async\s+)?function\b")

PROMPT = {
    "python": (
        "Task {tid}: main.py is a small self-contained Python program that runs top to "
        "bottom. Work out which function calls actually execute at runtime and write the "
        "dynamic call graph to output/callgraph.json: one JSON object mapping each caller "
        "to the array of callees it invokes (callees that call nothing may map to [] or be "
        "omitted — only edges are scored). Name every function by its module-qualified "
        "path with the module called 'main': top-level code is the caller \"main\", "
        "methods are \"main.Class.method\", nested functions append their name, lambdas "
        "get numbered frames \"<lambda1>\", \"<lambda2>\", ... in source order within "
        "their enclosing definition, and generator expressions appear as \"<genexpr>\"; "
        "list/set/dict comprehensions run inline in their enclosing frame (no frame of "
        "their own). Calls made while a class body executes are attributed to the class "
        "name as the caller. An object construction is traced as a call to "
        "Class.__init__ only when the program defines an __init__ for it (default "
        "object construction is invisible to the trace). Record only calls a real "
        "execution performs, not every syntactic call site. Grading compares "
        "(caller, callee) edges as a set with F1 partial credit; calls into the standard "
        "library or builtins are ignored, and a constructor call may be written as the "
        "class name or Class.__init__ — both grade the same."
    ),
    "javascript": (
        "Task {tid}: main.js is a small self-contained Node.js program that runs top to "
        "bottom. Work out which function calls actually execute at runtime and write the "
        "dynamic call graph to output/callgraph.json: one JSON object mapping each caller "
        "to the array of callees it invokes (callees that call nothing may map to [] or be "
        "omitted — only edges are scored). Name every function by its module-qualified "
        "path with the module called 'main': top-level code is the caller \"main\", "
        "methods are \"main.Class.method\", nested/inner functions append their name, "
        "anonymous arrow functions get numbered frames \"<arrow1>\", \"<arrow2>\", ... in "
        "source order within their enclosing frame, and calls through a required module "
        "member use the access path as written (e.g. \"main.fs.readFileSync\"). Record "
        "only calls a real execution performs, not every syntactic call site. Grading "
        "compares (caller, callee) edges as a set with F1 partial credit; calls into the "
        "JavaScript/Node standard library or builtins are ignored, and a constructor call "
        "may be written as the class name or Class.constructor — both grade the same."
    ),
}

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — TraceEval runtime call-graph prediction ({split_u} split, {size_u} size)

Source: TraceEval (arXiv 2605.11006, github.com/yikun-li/TraceEva, data CC-BY 4.0),
fetched 2026-08-11. Small real-world Python/JavaScript programs (< 80 lines, mined from
1,600+ GitHub repos) each paired with a tracer-witnessed runtime call graph; the task is
to predict the {{caller: [callees]}} edge set from source alone. Pool: the benchmark's
held-out TEST split only (its train split ships with synthesized reasoning traces meant
for fine-tuning — a contamination magnet), filtered to the uniform single-file subset
(main.py/main.js + callgraph.json; Java dropped — nested package trees are a different
fixture shape) with >= 2 normalized ground-truth edges, minus JS programs that assign
anonymous functions to object members (the tracer cannot name such frames, so their real
calls are missing from the ground truth — unwinnable). Instances recorded in
skill-building/task-blocklist.json (LLM spec-audit flags, manual autopsies) are excluded
before splitting.

Selection is deterministic: programs are split 1:1:3 train:val:test BY SOURCE REPO
(sibling programs from one repo share code style; the benchmark's own canonical split is
also repo-level) via suitegen.split_hashed over per-language repo lists; within each
window programs are ordered by (normalized edge count, id) and tier counts picked evenly
from that order, so tiers are difficulty-stratified. Suites are language-balanced: half
Python, half JavaScript ({counts}). The lite suite is a nested, evenly-picked subset of
medium — iterate on lite, report on medium.

Contamination note: the source programs are public GitHub code (pre-cutoff), but the
traced call-graph labels were first published May 2026 — after current subject-model
cutoffs — and the pool avoids the benchmark's fine-tuning split entirely; the loop's
metric is in any case the skill-vs-baseline delta on identical tasks. Intended worker
tier: UNMEASURED — gauge the subject model on trc-train-lite before building anything on
these numbers (open-model published F1 does not transfer).

The grader (run-eval.py + vendored normalize_edges.py, the benchmark's own normalization)
flattens both ground truth and deliverable to (caller, callee) edge sets, collapses
constructor surface forms, drops standard-library/builtin endpoints symmetrically, then
scores `edge_f1` = F1 of predicted vs true edges (continuous partial credit) and `solved`
= 1.0 iff the normalized sets are identical. Missing or malformed output scores 0.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("trc_grader", os.path.join(HERE, "run-eval.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def load_pool(grader):
    """Uniform single-file test-split programs with >= MIN_EDGES normalized edges."""
    zpath = os.path.join(DATA, "traceeval.zip")
    ids_path = os.path.join(DATA, "test_ids.json")
    if not (os.path.exists(zpath) and os.path.exists(ids_path)):
        sys.exit("data/traceeval.zip or data/test_ids.json missing — fetch them (see header)")
    with open(ids_path, encoding="utf-8") as f:
        test_ids = json.load(f)
    z = zipfile.ZipFile(zpath)
    names = set(n for n in z.namelist() if not n.startswith("__MACOSX"))

    pool, nonuniform, thin, anon = [], 0, 0, 0
    for lang, mainfile in LANGS:
        for pid in test_ids[lang]:
            base = f"benchmark/{lang}/{pid}/"
            files = {n[len(base):] for n in names
                     if n.startswith(base) and n != base and ".DS_Store" not in n}
            if files - {"README.md"} != {mainfile, "callgraph.json"}:
                nonuniform += 1
                continue
            source = z.read(base + mainfile).decode("utf-8")
            if lang == "javascript" and JS_ANON_MEMBER.search(source):
                anon += 1
                continue
            cg = json.loads(z.read(base + "callgraph.json").decode("utf-8"))
            n_edges = len(grader.edges(cg, lang))
            if n_edges < MIN_EDGES:
                thin += 1
                continue
            readme = z.read(base + "README.md").decode("utf-8") if "README.md" in files else ""
            m = re.search(r"^Source:\s*(\S+)", readme, re.M)
            pool.append({
                "id": f"{lang}/{pid}",
                "lang": lang,
                "mainfile": mainfile,
                "repo": re.sub(r"_\d+$", "", pid),
                "source": source,
                "cg": cg,
                "norm_edges": n_edges,
                "origin": m.group(1) if m else "",
            })
    print(f"pool: {len(pool)} kept ({nonuniform} non-uniform, {thin} < {MIN_EDGES} normalized "
          f"edges, {anon} JS with untraceable anonymous member functions)")
    return pool


def task_files(it):
    model_files = {it["mainfile"]: it["source"]}
    grader_files = {"expected.json": json.dumps(it["cg"], indent=1)}
    return model_files, grader_files


def add_task(writer, tid, it):
    model_files, grader_files = task_files(it)
    writer.add_task(
        tid, PROMPT[it["lang"]].format(tid=tid),
        model_files=model_files,
        grader_files=grader_files,
        required=["callgraph.json"],
        meta={
            "source_id": it["id"],
            "language": it["lang"],
            "origin_repo": it["origin"],
            "norm_edges": it["norm_edges"],
        },
    )


def compute_plan(grader, skill_dir):
    """The SELECTION: blocklist-filter, repo-level split per language, stratified tiers.
    Runs only on --redeal or a first build; ordinary rebuilds reproduce the manifest."""
    pool = suitegen.apply_blocklist(load_pool(grader), lambda it: it["id"], suitegen.load_blocklist(skill_dir))
    chosen = {f"trc-{s}-{size}": [] for s in ("train", "val", "test") for size in ("medium", "lite")}
    for lang, _ in LANGS:
        items = [it for it in pool if it["lang"] == lang]
        repos = sorted({it["repo"] for it in items})
        windows = dict(zip(["train", "val", "test"],
                           suitegen.split_hashed(repos, id_of=lambda r: f"{lang}/{r}", ratio=RATIO)))
        for split in ["train", "val", "test"]:
            in_win = set(windows[split])
            progs = sorted((it for it in items if it["repo"] in in_win),
                           key=lambda it: (it["norm_edges"], it["id"]))
            print(f"  {lang} {split}: {len(windows[split])} repos, {len(progs)} programs")
            medium = suitegen.pick_evenly(progs, MEDIUM[split])
            chosen[f"trc-{split}-medium"] += medium
            chosen[f"trc-{split}-lite"] += suitegen.pick_evenly(medium, LITE[split])
    return chosen


def plan_from_manifest(manifest, grader):
    """Rebuild exactly the recorded selection — no re-filtering, no re-split; a recorded id
    missing from the raw data is a hard error (upstream drift)."""
    by_id = {it["id"]: it for it in load_pool(grader)}
    plan = {}
    for suite, entries in manifest.items():
        missing = [e["id"] for e in entries if e["id"] not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — upstream drifted "
                     f"(re-fetch the recorded version, or --redeal deliberately)")
        plan[suite] = [by_id[e["id"]] for e in entries]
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
        plan = plan_from_manifest(manifest["suites"], grader)

    counts = ", ".join(f"{s}={len(plan[f'trc-{s}-medium'])}" for s in ["train", "val", "test"])
    record = {}
    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        for size in ["medium", "lite"]:
            suite = f"trc-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, it in enumerate(plan[suite], 1):
                sha = suitegen.task_sha(*task_files(it))
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": it["id"], "sha": sha, "norm_edges": it["norm_edges"]})
                add_task(w, f"t{i}", it)
            w.finish()
            for g in GRADER_FILES:
                shutil.copyfile(os.path.join(HERE, g), os.path.join(sdir, g))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(),
                                        size_u=size.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "traceeval", record)


if __name__ == "__main__":
    main()
