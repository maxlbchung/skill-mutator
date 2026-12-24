#!/usr/bin/env python3
"""Build the dsc-{train,val,test}-{lite,medium} suites from DSCodeBench.

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (filter + gold check +
                                      # split) and rewrite the manifest — an explicit act

Source: DSCodeBench (Ouyang, Huang, Guo, Sun, Zhu, Zhang — arXiv 2505.15621, AAAI 2026),
official repo https://github.com/ShuyinOuyang/DSCodeBench, commit
e75ef26fedea7415bdffd3e1cbff95ddad89e7e2. Raw data (gitignored):

    curl -sL https://raw.githubusercontent.com/ShuyinOuyang/DSCodeBench/e75ef26fedea7415bdffd3e1cbff95ddad89e7e2/benchmark/DSCodeBench.json \
         -o data/DSCodeBench.json

1,000 JSONL rows: {problem_id, library, code_problem, ground_truth_code, test_script},
spanning 10 Python DS libraries. Each problem is "implement the described function"; the
test_script defines test_case_input_generator(n) producing randomized (but seedable)
inputs, and grading compares the candidate's per-input return values against the
reference implementation's (see skill-building/run-eval.py, which mirrors the official
run_test.py semantics).

Uniform subset (one grader, CPU-only, this machine):
  - libraries numpy / pandas / scipy / sklearn / lightgbm only (497 of 1000) — drops
    matplotlib+seaborn (SSIM image comparison), tensorflow/keras/pytorch (heavy,
    GPU-adjacent, nondeterminism-prone);
  - rows whose gold/testgen import anything outside stdlib + those five libs are dropped
    (torch/networkx/xgboost/tqdm stragglers);
  - the pool is then capped to ~1/3 per library via pick_evenly over id-sorted lists
    (gold-checking all 480 would cost an hour for no extra suite capacity — 160 covers
    the medium tier with headroom).
Environment note: the golds were checked under numpy 2.2.6, pandas 3.0.0, scipy 1.18.0,
scikit-learn 1.9.0, lightgbm 4.7.0 — NEWER than the benchmark's pins (numpy 1.26, pandas
2.2.3, ...). The manifest records these versions; a rebuild under others warns, each suite
carries them in env.json, and the grader exits 3 (never a score) when a reference fails.

Gold check (--redeal only, GOLD_WORKERS at a time like a real run): each pooled instance is
graded with the reference solution as the deliverable via the real grader. Dropped and
recorded in skill-building/task-blocklist.json (suitegen.record_faulty, source "gold-check"):
  - references that do not score exactly 1.0 here (they fail or are nondeterministic);
  - references slower than MAX_GOLD_SEC — under load they would time out in the grader;
  - references whose output changes with the state of the GLOBAL random generator: a solution
    only matches by making the same draws in the same order, which a spec in prose does not pin.

Test cap: the official runner generates n=200 inputs per problem; we call the same
generator with n=N_TESTS (20) — logged in each meta.json as tests_kept/tests_available
(suitegen.cap_tests does not apply: tests are generated on demand, not enumerated).

Splits 1:1:3 via suitegen.split_hashed_trainval over problem_id, with
key=(library, len(ground_truth_code)) — a library+complexity covariate — so train and
val carry matched library/length profiles and tier picks come out stratified. Medium
(20/20/60) is picked evenly over the key-ordered windows; lite (6/6/18) is picked
evenly from medium — a nested subset, so lite predicts medium.

Contamination: DSCodeBench problems derive from public GitHub code and the benchmark
has been public since May 2025 — near/before candidate subject-model cutoffs, so
absolute scores may be memorization-inflated; the loop's metric is the skill-vs-baseline
delta on identical tasks.

eval/ is fully gitignored; this script regenerates everything in each suite dir
(fixtures, tasks.jsonl, suite.md, and the grader copied from skill-building/run-eval.py
— the source of truth).
"""

import ast
import importlib.util
import json
import os
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data", "DSCodeBench.json")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

LIBS = ["numpy", "pandas", "scipy", "sklearn", "lightgbm"]
POOL_FRACTION = 3          # keep ~1/3 of each library's rows (gold-check cost bound)
RATIO = (1, 1, 3)
MEDIUM = {"train": 20, "val": 20, "test": 60}
LITE = {"train": 6, "val": 6, "test": 18}
N_TESTS = 20
N_TESTS_OFFICIAL = 200     # what the upstream runner generates
TIMEOUT_SEC = 240          # the delivered module's run over all inputs
GOLD_WORKERS = 6           # config.json's concurrency
MAX_GOLD_SEC = 30

PROMPT = (
    "Task {tid}: problem.md specifies a Python data-science function to implement — its "
    "exact signature, the logic it must follow, and its input/output formats. Write a "
    "complete, self-contained Python module to output/solution.py that defines that "
    "function (same name, same parameters) plus whatever imports and helpers it needs. "
    "The module is executed then the function is called directly, so avoid top-level "
    "code that runs work or crashes on import. Grading calls your function on "
    f"{N_TESTS} hidden seeded pseudo-random inputs and deep-compares each return value "
    "against a reference implementation's (numeric arrays/frames/scalars compared with "
    "tolerance; each input scored independently) under a "
    f"{TIMEOUT_SEC}-second overall time limit. Available third-party libraries: numpy, "
    "pandas, scipy, scikit-learn, lightgbm."
)

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
---

# {suite} — DSCodeBench data-science function synthesis ({split_u} split, {size_u} size)

Provenance: DSCodeBench (arXiv 2505.15621, AAAI 2026), official repo
github.com/ShuyinOuyang/DSCodeBench @ e75ef26, benchmark/DSCodeBench.json — 1,000
"implement the described data-science function" problems mined from GitHub across 10
Python libraries. Uniform subset: numpy/pandas/scipy/sklearn/lightgbm only (drops
matplotlib+seaborn image-SSIM grading and the tensorflow/keras/pytorch deep-learning
third), rows importing anything beyond stdlib + those five libs dropped, pool capped to
~1/3 per library via pick_evenly over id-sorted lists ({pool} instances after the gold
check). Every pooled instance passed a build-time gold check — the reference solution
graded 1.0 in under 30 s with 6 cells in parallel, under the package versions in env.json
(newer than the benchmark's pins), and its output does not hang on the order of its draws
from the global random generator; the rest are blocklisted in
skill-building/task-blocklist.json.

Selection (deterministic, no RNG): suitegen.split_hashed_trainval at 1:1:3
train:val:test over problem_id ({windows}) — the test window is a sha256 shuffle cut
exactly as split_hashed cuts it, so test membership is fixed independent of the
train/val boundary; the train+val remainder is dealt round-robin in
(library, len(ground_truth_code), salted sha256) order, so train and val carry matched
library and complexity profiles. Medium ({med_counts}) is picked evenly over the
key-ordered windows (library/complexity-stratified); lite is picked evenly from medium
— a nested subset, so lite predicts medium. This suite: {n} tasks — {libdist}.

Grading (run-eval.py, no LLM judge; follows the official run_test.py, deviations listed in
its header): generate {n_tests} seeded inputs with the problem's own
test_case_input_generator (official uses 200; meta.json logs kept/available), run the
reference and the delivered module on them in separate processes, re-seeding random/numpy
before each call, and deep-compare per-input return values (numpy/pandas/scipy.sparse/
sklearn/lightgbm aware, tolerance-based; numpy and Python scalars of one kind are equal).
`pass_rate` = fraction of inputs matched (continuous partial credit — a candidate exception
or timeout on one input fails that input only); `solved` = 1.0 iff all match.
Missing/crashing solutions score 0; a failing reference exits 3 and is never scored.
{TIMEOUT} s limit for the delivered module.

Contamination: public since May 2025, mined from public GitHub — absolute scores may be
memorization-inflated; the loop's metric is the skill-induced delta. Intended worker
tier: haiku/sonnet (GPT-4o scored 0.392 pass@1 on the full benchmark; run a no-skill
baseline before reading much into absolute numbers).

This prose is human-only — it is never sent to the model. The per-task build
instruction lives in tasks.jsonl; the capability lives in the skill under evaluation.
gold.py / testgen.py / grade.json are grader files: never declared as task inputs, so
the harness never provisions them into the agent's cell.
"""

ALLOWED_MODULES = set(sys.stdlib_module_names) | set(LIBS) | {"__future__"}


def imported_modules(code):
    out = set()
    for n in ast.walk(ast.parse(code)):
        if isinstance(n, ast.Import):
            out |= {a.name.split(".")[0] for a in n.names}
        elif isinstance(n, ast.ImportFrom) and n.module and n.level == 0:
            out.add(n.module.split(".")[0])
    return out


def main_function(gold_code):
    """The target function = the LAST top-level def (official heuristic; verified to
    match the signature named in every kept problem statement)."""
    fns = [n for n in ast.parse(gold_code).body
           if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    f = fns[-1]
    return f.name, len(f.args.args)


def load_pool():
    if not os.path.exists(DATA):
        sys.exit("no data/DSCodeBench.json — download it (see header)")
    with open(DATA, encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    by_lib = {lib: [] for lib in LIBS}
    dropped_imports = 0
    for r in rows:
        if r["library"] not in by_lib:
            continue
        if not (imported_modules(r["ground_truth_code"])
                | imported_modules(r["test_script"])) <= ALLOWED_MODULES:
            dropped_imports += 1
            continue
        r["_func"], nparams = main_function(r["ground_truth_code"])
        r["_unpack"] = nparams != 1
        by_lib[r["library"]].append(r)
    pool = []
    for lib in LIBS:
        rows_lib = sorted(by_lib[lib], key=lambda r: int(r["problem_id"].rsplit("_", 1)[1]))
        take = round(len(rows_lib) / POOL_FRACTION)
        pool += suitegen.pick_evenly(rows_lib, take)
        print(f"  {lib}: {take}/{len(rows_lib)} rows pooled")
    print(f"pool: {len(pool)} instances ({dropped_imports} dropped for extra imports)")
    return pool


def grade_config(r):
    return {"func": r["_func"], "unpack": r["_unpack"],
            "n_tests": N_TESTS, "timeout_sec": TIMEOUT_SEC}


def task_files(r):
    model_files = {"problem.md": r["code_problem"].strip() + "\n"}
    grader_files = {
        "gold.py": r["ground_truth_code"].rstrip("\n") + "\n",
        "testgen.py": r["test_script"].rstrip("\n") + "\n",
        "grade.json": grade_config(r),
    }
    return model_files, grader_files


def load_grader():
    spec = importlib.util.spec_from_file_location("dsc_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def gold_check_one(grader, r):
    """Why the reference cannot be a task, or None."""
    _, key = task_files(r)
    v = grader.grade(key["gold.py"], key)
    if "infra" in v or v["first_fail"]:
        return "gold fails: " + (v.get("infra") or v["first_fail"])
    if v["gold_seconds"] > MAX_GOLD_SEC:
        return f"gold too slow: over {MAX_GOLD_SEC}s with {GOLD_WORKERS} cells in parallel"
    v = grader.grade(key["gold.py"], key, call_seed=1042)
    if "infra" in v or v["first_fail"]:
        return "gold's output depends on the order of its draws from the global random generator"
    return None


def verify_pool(pool, grader, skill_dir):
    kept, dropped = [], []
    t0 = time.time()
    with ThreadPoolExecutor(GOLD_WORKERS) as ex:
        for r, why in zip(pool, ex.map(lambda r: gold_check_one(grader, r), pool)):
            if why is None:
                kept.append(r)
            else:
                dropped.append((r["problem_id"], why))
                print(f"  DROP {r['problem_id']}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped ({time.time() - t0:.0f}s)")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "dscodebench", [
            {"id": pid, "source": "gold-check", "reason": why} for pid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    return kept


def sort_key(r):
    return (r["library"], len(r["ground_truth_code"]))


def compute_plan(grader, skill_dir):
    """The SELECTION: filter, blocklist, gold-check, split, tier. Runs only on --redeal
    or a first build; ordinary rebuilds reproduce the committed manifest."""
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["problem_id"],
                                    suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, grader, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["problem_id"], ratio=RATIO, key=sort_key)))
    extra = {
        "pool": len(pool),
        "windows": ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]),
        "packages": grader.package_versions(),
    }
    print(f"splits: {extra['windows']}")
    plan = {}
    for split in ["train", "val", "test"]:
        medium = suitegen.pick_evenly(windows[split], min(MEDIUM[split], len(windows[split])))
        plan[f"dsc-{split}-medium"] = medium
        plan[f"dsc-{split}-lite"] = suitegen.pick_evenly(medium, min(LITE[split], len(medium)))
    return plan, extra


def plan_from_manifest(doc):
    """Rebuild exactly the recorded selection; a recorded id missing from the raw data is
    a hard error (upstream drift or wrong data file)."""
    by_id = {r["problem_id"]: r for r in load_pool()}
    plan = {}
    for suite, entries in doc["suites"].items():
        missing = [e["id"] for e in entries if e["id"] not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — re-fetch the "
                     f"recorded commit, or --redeal deliberately")
        plan[suite] = [by_id[e["id"]] for e in entries]
    return plan, doc["extra"]


def main():
    grader = load_grader()
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    if manifest is None:
        plan, extra = compute_plan(grader, skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan, extra = plan_from_manifest(manifest)
        for name, have in grader.package_versions().items():
            if have != extra["packages"][name]:
                print(f"WARNING: {name} {have} installed, golds were checked under {extra['packages'][name]}")
    med_counts = "/".join(str(MEDIUM[s]) for s in ["train", "val", "test"])

    record = {}
    for split in ["train", "val", "test"]:
        for size in ["medium", "lite"]:
            suite = f"dsc-{split}-{size}"
            chosen = plan[suite]
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, r in enumerate(chosen, 1):
                model_files, grader_files = task_files(r)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": r["problem_id"], "sha": sha})
                w.add_task(
                    f"t{i}", PROMPT.format(tid=f"t{i}"),
                    model_files=model_files,
                    grader_files=grader_files,
                    required=["solution.py"],
                    meta={
                        "source_id": r["problem_id"],
                        "library": r["library"],
                        "func": r["_func"],
                        "gt_len": len(r["ground_truth_code"]),
                        "tests_kept": N_TESTS,
                        "hidden_tests": N_TESTS,
                        "tests_available": N_TESTS_OFFICIAL,
                    },
                )
                suitegen.write_gold(sdir, f"t{i}", "solution.py", r["ground_truth_code"])
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "env.json"), "w", encoding="utf-8", newline="\n") as f:
                json.dump({"packages": extra["packages"]}, f, indent=1)
            libdist = " / ".join(f"{lib} {sum(1 for r in chosen if r['library'] == lib)}"
                                 for lib in LIBS)
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split=split, split_u=split.upper(),
                                        size_u=size.upper(), pool=extra["pool"],
                                        windows=extra["windows"], med_counts=med_counts,
                                        n=len(chosen), libdist=libdist, n_tests=N_TESTS,
                                        TIMEOUT=TIMEOUT_SEC))
            print(f"{suite}: grader + suite.md written ({libdist})")
    if manifest is None:
        suitegen.write_manifest(skill_dir, "dscodebench", record, extra)


if __name__ == "__main__":
    main()
