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
  - is PYTHON ONLY. Java is a different fixture shape (nested package trees). JavaScript
    was dealt until 2026-12 and dropped because its ground truth does not follow any rule
    a prompt can state: calls made inside anonymous arrows are sometimes attributed to the
    enclosing named function and sometimes to an <arrowN> frame, sibling functions are
    named as if nested (main.createRoute.isSameRoute), wrapper edges are invented
    (main.UpdateAvailableModal.handleShow -> main.handleShow), and at least one program
    ships another program's graph. An AST check flagged 17 of the 50 dealt JS tasks;
  - filters to the uniform single-file subset — programs whose files are exactly
    {main.py, callgraph.json, README.md?}; every surviving program is < 80 lines, < 5 KB;
  - requires >= MIN_EDGES normalized ground-truth edges (post stdlib-drop/init-collapse,
    computed with the same vendored normalize_edges the grader uses) so every task has a
    continuous gradient and an empty submission can never score 1.0;
  - keeps only programs whose ground truth follows the naming rule the prompt states
    (truth_error, checked against the program's AST): every caller and callee must be a
    lexically real function, lambda or generator frame, and no class may appear as a
    CALLEE. The upstream tracer records executing a class BODY as a call to the class, but
    only for some classes (every lower-case-named one, 4% of the others), which no reader
    of the program could predict — a solver following the prompt lost edges for being right;
  - splits by SOURCE REPO, not program: program ids are <repo>_<nnnn> and sibling
    programs from one repo share code style (the benchmark's own canonical split is also
    repo-level) — suitegen.split_hashed over the repo list at 1:1:3, then each window's
    programs are ordered by (normalized edge count, id) and tier counts are pick_evenly'd
    from that order, so every tier is difficulty-stratified. Medium is 20/20/60; lite is
    6/6/18, picked evenly from medium so lite nests inside medium.

No gold check runs here: the ground truth is already mechanically execution-witnessed
upstream (the paper's deterministic-replay tracer regression), and grading the shipped
answer against itself is a tautology. Faulty instances found by the LLM spec audit
(audit-tasks.mjs) or by hand go in skill-building/task-blocklist.json and are excluded
from the pool before splitting.

The whole eval/ tree is rebuildable from this script alone (fixtures, suite.md prose, and
the grader pair run-eval.py + normalize_edges.py copied from skill-building/ — the source
of truth).
"""

import ast
import importlib.util
import json
import os
import re
import shutil
import sys
import warnings
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_FILES = ["run-eval.py", "normalize_edges.py"]

RATIO = (1, 1, 3)
LANG, MAINFILE = "python", "main.py"
MEDIUM = {"train": 20, "val": 20, "test": 60}
LITE = {"train": 6, "val": 6, "test": 18}
MIN_EDGES = 2

PROMPT = (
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
    "their own). An inherited method or constructor is named by the class that defines "
    "it. Calls made while a class body executes are attributed to the class name as the "
    "caller; executing the class body is not itself recorded as a call. An object "
    "construction is traced as a call to Class.__init__ only when the program defines "
    "an __init__ for it (default object construction is invisible to the trace). Record "
    "only calls a real execution performs, not every syntactic call site. Grading "
    "compares (caller, callee) edges as a set with F1 partial credit; calls into the "
    "standard library or builtins are ignored, and a constructor call may be written as "
    "the class name or Class.__init__ — both grade the same."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — TraceEval runtime call-graph prediction ({split_u} split, {size_u} size)

Source: TraceEval (arXiv 2605.11006, github.com/yikun-li/TraceEva, data CC-BY 4.0),
fetched 2026-08-11. Small real-world Python programs (< 80 lines, mined from GitHub repos)
each paired with a tracer-witnessed runtime call graph; the task is to predict the
{{caller: [callees]}} edge set from source alone. Pool: the benchmark's held-out TEST split
only (its train split ships with synthesized reasoning traces meant for fine-tuning — a
contamination magnet), filtered to single-file Python programs (main.py + callgraph.json)
with >= 2 normalized ground-truth edges whose ground truth follows the naming rule the
prompt states: every name resolves to a real function/lambda/generator frame in the
program's AST and no class body is recorded as a callee (the upstream tracer does that for
some classes only). JavaScript is excluded because its ground truth attributes and names
frames inconsistently. Instances recorded in skill-building/task-blocklist.json (manual
autopsies) are excluded before splitting. {pool_note}

Selection is deterministic: programs are split 1:1:3 train:val:test BY SOURCE REPO
(sibling programs from one repo share code style; the benchmark's own canonical split is
also repo-level) via suitegen.split_hashed over the repo list; within each window programs
are ordered by (normalized edge count, id) and tier counts picked evenly from that order,
so tiers are difficulty-stratified ({counts}). The lite suite is a nested, evenly-picked
subset of medium — iterate on lite, report on medium.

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
= 1.0 iff the normalized sets are identical. Missing or malformed output scores 0 on both;
a broken answer key makes the grader exit with code 3 instead (infrastructure, not a zero).

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("trc_grader", os.path.join(HERE, "run-eval.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def scope_names(source):
    """(functions, classes): every qualified name the prompt's naming rule can produce for
    this program — functions/methods, <lambdaN> numbered in source order per enclosing
    definition, <genexpr>, and "main" itself."""
    funcs, classes = {"main"}, set()

    def visit(node, scope, lambdas):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for part in [*node.decorator_list, node.args, node.returns]:
                if part is not None:
                    visit(part, scope, lambdas)
            name = f"{scope}.{node.name}"
            funcs.add(name)
            inner = [0]
            for stmt in node.body:
                visit(stmt, name, inner)
        elif isinstance(node, ast.ClassDef):
            for part in [*node.decorator_list, *node.bases, *(k.value for k in node.keywords)]:
                visit(part, scope, lambdas)
            name = f"{scope}.{node.name}"
            classes.add(name)
            inner = [0]
            for stmt in node.body:
                visit(stmt, name, inner)
        elif isinstance(node, ast.Lambda):
            lambdas[0] += 1
            name = f"{scope}.<lambda{lambdas[0]}>"
            funcs.add(name)
            visit(node.args, scope, lambdas)
            visit(node.body, name, [0])
        elif isinstance(node, ast.GeneratorExp):
            name = f"{scope}.<genexpr>"
            funcs.add(name)
            inner = [0]
            for child in ast.iter_child_nodes(node):
                visit(child, name, inner)
        else:
            for child in ast.iter_child_nodes(node):
                visit(child, scope, lambdas)

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # invalid escapes in upstream sources
        tree = ast.parse(source)
    visit(tree, "main", [0])
    return funcs, classes


def truth_error(source, cg):
    """None when every ground-truth edge follows the prompt's naming rule, else why not."""
    funcs, classes = scope_names(source)
    for caller, callees in cg.items():
        for callee in callees:
            if not isinstance(callee, str):
                return "non-string callee"
            if callee in classes:
                return "class body recorded as a callee"
            if callee not in funcs:
                return "callee is not a lexical name"
        if callees and caller not in funcs and caller not in classes:
            return "caller is not a lexical name"
    return None


def load_pool(grader):
    """Uniform single-file Python test-split programs with >= MIN_EDGES normalized edges
    and a ground truth that follows the prompt's naming rule."""
    zpath = os.path.join(DATA, "traceeval.zip")
    ids_path = os.path.join(DATA, "test_ids.json")
    if not (os.path.exists(zpath) and os.path.exists(ids_path)):
        sys.exit("data/traceeval.zip or data/test_ids.json missing — fetch them (see header)")
    with open(ids_path, encoding="utf-8") as f:
        test_ids = json.load(f)
    z = zipfile.ZipFile(zpath)
    names = set(n for n in z.namelist() if not n.startswith("__MACOSX"))

    pool, dropped = [], {}
    for pid in test_ids[LANG]:
        base = f"benchmark/{LANG}/{pid}/"
        files = {n[len(base):] for n in names
                 if n.startswith(base) and n != base and ".DS_Store" not in n}
        why = None
        if files - {"README.md"} != {MAINFILE, "callgraph.json"}:
            why = "non-uniform files"
        else:
            source = z.read(base + MAINFILE).decode("utf-8")
            cg = json.loads(z.read(base + "callgraph.json").decode("utf-8"))
            n_edges = len(grader.edges(cg, LANG))
            why = f"< {MIN_EDGES} normalized edges" if n_edges < MIN_EDGES else truth_error(source, cg)
        if why:
            dropped[why] = dropped.get(why, 0) + 1
            continue
        readme = z.read(base + "README.md").decode("utf-8") if "README.md" in files else ""
        m = re.search(r"^Source:\s*(\S+)", readme, re.M)
        pool.append({
            "id": f"{LANG}/{pid}",
            "repo": re.sub(r"_\d+$", "", pid),
            "source": source,
            "cg": cg,
            "norm_edges": n_edges,
            "origin": m.group(1) if m else "",
        })
    print(f"pool: {len(pool)} of {len(test_ids[LANG])} {LANG} programs kept; dropped {dropped}")
    return pool


def task_files(it):
    model_files = {MAINFILE: it["source"]}
    grader_files = {"expected.json": json.dumps(it["cg"], indent=1)}
    return model_files, grader_files


def add_task(writer, tid, it):
    model_files, grader_files = task_files(it)
    writer.add_task(
        tid, PROMPT.format(tid=tid),
        model_files=model_files,
        grader_files=grader_files,
        required=["callgraph.json"],
        meta={
            "source_id": it["id"],
            "language": LANG,
            "origin_repo": it["origin"],
            "norm_edges": it["norm_edges"],
        },
    )


def compute_plan(grader, skill_dir):
    """The SELECTION: blocklist-filter, repo-level split, stratified tiers. Runs only on
    --redeal or a first build; ordinary rebuilds reproduce the manifest."""
    pool = suitegen.apply_blocklist(load_pool(grader), lambda it: it["id"], suitegen.load_blocklist(skill_dir))
    repos = sorted({it["repo"] for it in pool})
    windows = dict(zip(["train", "val", "test"],
                       suitegen.split_hashed(repos, id_of=lambda r: f"{LANG}/{r}", ratio=RATIO)))
    plan = {}
    for split in ["train", "val", "test"]:
        in_win = set(windows[split])
        progs = sorted((it for it in pool if it["repo"] in in_win),
                       key=lambda it: (it["norm_edges"], it["id"]))
        print(f"  {split}: {len(windows[split])} repos, {len(progs)} programs")
        medium = suitegen.pick_evenly(progs, MEDIUM[split])
        plan[f"trc-{split}-medium"] = medium
        plan[f"trc-{split}-lite"] = suitegen.pick_evenly(medium, LITE[split])
    suitegen.assert_disjoint([plan[f"trc-{s}-medium"] for s in ["train", "val", "test"]],
                             lambda it: it["repo"], "repo")
    return plan, {"pool": len(pool), "repos": len(repos)}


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
        plan, extra = compute_plan(grader, skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan, extra = plan_from_manifest(manifest["suites"], grader), manifest["extra"]

    counts = ", ".join(f"{s}={len(plan[f'trc-{s}-medium'])}" for s in ["train", "val", "test"])
    pool_note = f"Pool after filters: {extra['pool']} programs from {extra['repos']} repos."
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
                                        size_u=size.upper(), counts=counts,
                                        pool_note=pool_note))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "traceeval", record, extra=extra)


if __name__ == "__main__":
    main()
