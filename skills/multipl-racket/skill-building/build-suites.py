#!/usr/bin/env python3
"""Build the rkt-{train,val,test}-{lite,full} suites from MultiPL-E humaneval-rkt.

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (blocklist + harness checks +
                                      # split) and rewrite the manifest — an explicit act

Source: HuggingFace nuprl/MultiPL-E (BSD-3-Clause with a no-ML-training rider; arXiv
2208.08227), config `humaneval-rkt`, split `test`, revision
28441b6024e71d4a1c1c0f6bf171c935cd5a43f2 (2025-07-15). Raw rows are fetched from the
datasets-server API and stored in data/ (gitignored):

    https://datasets-server.huggingface.co/rows?dataset=nuprl%2FMultiPL-E&config=humaneval-rkt&split=test&offset={0,100}&length=100

161 instances: each is an original HumanEval problem machine-translated to Racket — a
prompt (`#lang racket`, a `;;` docstring with worked examples, and the opening
`(define (<name> ...)` line) and a rackunit block of `(check-within (candidate ...)
expected 0.001)` assertions. MultiPL-E ships NO per-language gold solutions, so there is
no true gold check; this build substitutes a mechanical harness check per instance (see
verify_pool):

  - the check scanner must account for every `(check-within` occurrence;
  - the hidden tests chunk (check-within turned into thunks with a deep tolerance-compare; rackunit is NOT required)
    must run under the real grader against a do-nothing stub, and the stub must NOT pass
    every check (a stub that solves the task cannot discriminate);
  - at least MIN_HIDDEN checks must call the function on inputs the spec's worked examples
    do not show — several instances test little beyond the examples the agent can read, so
    hardcoding those would score near full marks;
  - failures are recorded in skill-building/task-blocklist.json (suitegen.record_faulty)
    alongside LLM spec-audit flags and manual autopsies; blocklisted ids are excluded from
    the pool before splitting, permanently.

Splits are 1:1:3 via suitegen.split_hashed_trainval over the stable dataset `name`
(e.g. HumanEval_0_has_close_elements): the test window is a sha256 shuffle cut exactly as
split_hashed cuts it, so test membership never moves when train/val are re-cut; the
train+val remainder is dealt round-robin on an independent salted hash (no difficulty
covariate exists in the raw data). Full = the MEDIUM tier (20/20/60); lite (6/6/18) is
picked evenly from full over the same order — a nested subset, so lite scores predict
full.

Contamination: HumanEval (2021) is heavily memorized in Python, but these are Racket
translations (2022) — Racket is the language where cross-language transfer measures
weakest (CRUXEval-X; MultiPL-T pass@1 4.7-21.9% across 1B-70B code models), so headroom
is real. The loop's metric is the skill-induced DELTA on identical tasks, which
memorization shifts for skill and baseline alike.

The whole eval/ tree is rebuildable from this script alone (fixtures, suite.md prose, and
the grader copied from skill-building/run-eval.py — the source of truth).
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

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

RATIO = (1, 1, 3)
MIN_HIDDEN = 3
FULL = {"train": 20, "val": 20, "test": 60}   # medium tier
LITE = {"train": 6, "val": 6, "test": 18}

PROMPT = (
    "Task {tid}: spec.rkt holds a documented Racket function spec — a `#lang racket` "
    "module with `;;` comment lines describing the behavior (with worked `>>>` examples) "
    "followed by the opening line of the target definition. Write the COMPLETE working "
    "implementation to output/solution.rkt: a full `#lang racket` module containing the "
    "finished `(define ({fn} ...) ...)` (restate the signature from spec.rkt) plus any "
    "helpers it needs. Grading appends hidden test cases beneath your module and runs it "
    "once: each case (10-second limit) calls the function and deep-compares the result "
    "against an expected value (numeric tolerance 0.001, recursing through lists and "
    "structures; everything else equal?), scored independently, so a runtime error in one "
    "case does not void the others. If the module fails to compile — including an "
    "unfinished define — every case counts as failed. Do not read stdin, call exit, or "
    "print to stdout."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
min_hidden_tests: 3
---

# {suite} — MultiPL-E Racket function synthesis ({split_u} split, {size_u} size)

Source: HuggingFace `nuprl/MultiPL-E` (BSD-3-Clause + no-ML-training rider, arXiv
2208.08227), config `humaneval-rkt`, revision `28441b6024e7`, 161 HumanEval problems
machine-translated to Racket: a `#lang racket` spec with a `;;` docstring and the
opening define line, and a hidden rackunit block of check-within assertions (tolerance
0.001). MultiPL-E ships no Racket gold solutions, so instead of a gold check every
pooled instance passes a build-time harness check: the check scanner must account for
every upstream check-within, a do-nothing stub must run the hidden checks end-to-end
without passing them all, and at least 3 checks must use inputs the spec's examples do
not show. Instances recorded in skill-building/task-blocklist.json
(harness-check failures under source "gold-check", LLM spec-audit flags, manual
autopsies) are excluded from the pool before splitting.

Selection is deterministic: split 1:1:3 train:val:test ({counts}) via
suitegen.split_hashed_trainval over the stable dataset name — the test window is a
sha256 shuffle cut exactly as split_hashed cuts it, so test membership is fixed
independent of the train/val boundary; the train+val remainder is dealt round-robin on
an independent salted hash (the raw data carries no difficulty covariate to stratify
by). Full = the medium tier (20/20/60); lite (6/6/18) is picked evenly from full — a
nested subset, so lite predicts full. Contamination note: HumanEval is memorized in
Python but these are Racket translations — the language with the weakest measured
cross-language transfer (MultiPL-T: 4.7-21.9% pass@1 across 1B-70B code models), so
real headroom is expected; the loop's metric is the skill-vs-baseline delta on
identical tasks. Intended worker tier: haiku first (subject Haiku 4.5 — run a no-skill
baseline; Racket is the harder of the two MultiPL-E benchmarks in this repo, so if
haiku floors, move the run to sonnet rather than discarding the benchmark).

Toolchain: the grader needs a Racket install — `racket` on PATH,
%LOCALAPPDATA%\\Racket\\racket.exe (minimal Racket is enough; the harness does not
require rackunit), or RACKET_EXE (see run-eval.py). The grader (run-eval.py) instantiates
the delivered solution.rkt as a module, then runs fixtures/<tid>/tests.rkt (one thunk per
upstream check-within, deep tolerance-compare) against its function, each check in its own
thread with a time limit: `pass_rate` = p/t (continuous partial credit; a crashing or
endless check fails only itself), `solved` = 1.0 iff every check passes.
Missing/non-compiling/timed-out deliverables score 0 — an unfinished define is a compile
error, which is the intended zero; a missing interpreter or broken fixture exits 3 and is
never scored.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""

RKT_PRELUDE = """\
(define (__within a b eps)
  (cond [(and (number? a) (number? b)) (<= (magnitude (- a b)) eps)]
        [(and (pair? a) (pair? b)) (and (__within (car a) (car b) eps) (__within (cdr a) (cdr b) eps))]
        [(and (vector? a) (vector? b)) (__within (vector->list a) (vector->list b) eps)]
        [(and (hash? a) (hash? b))
         (and (= (hash-count a) (hash-count b))
              (for/and ([(k v) (in-hash a)]) (and (hash-has-key? b k) (__within v (hash-ref b k) eps))))]
        [else (equal? a b)]))
(define-syntax-rule (check-within a b eps) (lambda () (__within a b eps)))
(lambda (candidate)
  (list
%s))
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("rkt_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def scan_statements(text, needle):
    """Extract each form starting at `needle` through its balanced closing paren
    (string-aware). Returns the form source texts in order."""
    stmts, i = [], 0
    while True:
        j = text.find(needle, i)
        if j < 0:
            break
        depth, k, instr, q = 0, j, False, ""
        while k < len(text):
            c = text[k]
            if instr:
                if c == "\\":
                    k += 2
                    continue
                if c == q:
                    instr = False
            elif c == '"':
                instr, q = True, c
            elif c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
                if depth == 0:
                    k += 1
                    break
            k += 1
        stmts.append(text[j:k])
        i = k
    return stmts


def hidden_checks(r, fn, stmts):
    """How many checks call the function on inputs the spec's examples do not show."""
    squash = lambda t: re.sub(r"\s+", "", t)
    spec = squash(r["prompt"])
    calls = [scan_statements(s, "(candidate")[0] for s in stmts]
    return sum(squash(c.replace("candidate", fn, 1)) not in spec for c in calls)


def build_harness(r):
    """(fn_name, check_count, tests_chunk) for one raw row — or (None, 0, reason).
    Sets r["_hidden"]."""
    tests = r["tests"]
    m = re.search(r"\(\s*candidate\s+([^)\s]+)\s*\)", tests)
    if not m:
        return None, 0, "no candidate binding in tests"
    stmts = scan_statements(tests, "(check-")
    nref = len(re.findall(r"\(check-within\s", tests))
    if len(stmts) != nref or not stmts:
        return None, 0, f"check scanner found {len(stmts)}, expected {nref} (non-check-within form?)"
    r["_hidden"] = hidden_checks(r, m.group(1), stmts)
    return m.group(1), len(stmts), RKT_PRELUDE % "\n".join("   " + s for s in stmts)


def load_pool():
    rows = []
    for fname in sorted(os.listdir(DATA)):
        if fname.startswith("rows-") and fname.endswith(".json"):
            with open(os.path.join(DATA, fname), encoding="utf-8") as f:
                rows += [r["row"] for r in json.load(f)["rows"]]
    if not rows:
        sys.exit("no data/rows-*.json found — fetch them (see header)")
    rows.sort(key=lambda r: int(r["name"].split("_")[1]))
    return rows


def verify_pool(pool, grader, skill_dir):
    """No gold solutions exist upstream; the mechanical substitute checks the TESTS: they must
    parse, run under the real grader against a do-nothing stub, not be passed by it, and hold
    MIN_HIDDEN checks the spec does not give away. Failures are dropped and blocklisted."""
    grader.racket_exe()  # a missing interpreter must stop the build, not blocklist the pool
    kept, dropped = [], []
    for r in pool:
        fn, count, harness = build_harness(r)
        if fn is None:
            dropped.append((r["name"], harness))
            continue
        if r["_hidden"] < MIN_HIDDEN:
            dropped.append((r["name"], f"only {r['_hidden']} of {count} checks go beyond the spec's examples"))
            continue
        try:
            passed, _ = grader.run_checks(f"#lang racket\n(define ({fn} . args) (void))\n", harness, fn, count)
        except SystemExit:
            dropped.append((r["name"], "tests chunk does not run"))
            continue
        if passed == count:
            dropped.append((r["name"], "stub passes every check — cannot discriminate"))
        else:
            r["_fn"], r["_checks"], r["_harness"] = fn, count, harness
            kept.append(r)
    for rid, why in dropped:
        print(f"  DROP id {rid}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "multipl-e-humaneval-rkt", [
            {"id": rid, "source": "gold-check", "reason": why} for rid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    return kept


def prep(r):
    """Ensure derived fields exist (idempotent) — manifest rebuilds skip verify_pool."""
    if "_harness" not in r:
        fn, count, harness = build_harness(r)
        if fn is None:
            sys.exit(f"{r['name']}: harness build failed on manifest rebuild: {harness}")
        r["_fn"], r["_checks"], r["_harness"] = fn, count, harness
    return r


def task_files(r):
    model_files = {"spec.rkt": r["prompt"].rstrip("\n") + "\n"}
    grader_files = {"tests.rkt": r["_harness"]}
    return model_files, grader_files


def add_task(writer, tid, r):
    model_files, grader_files = task_files(r)
    writer.add_task(
        tid, PROMPT.format(tid=tid, fn=r["_fn"]),
        model_files=model_files,
        grader_files=grader_files,
        required=["solution.rkt"],
        meta={
            "source_id": r["name"],
            "function": r["_fn"],
            "checks": r["_checks"],
            "hidden_tests": r["_hidden"],
            "original": r.get("original", ""),
            "prompt_terminology": r.get("prompt_terminology", ""),
            "doctests": r.get("doctests", ""),
        },
    )


def compute_plan(grader, skill_dir):
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["name"], suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, grader, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["name"], ratio=RATIO)))
    print("splits: " + ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]))
    plan = {}
    for split in ["train", "val", "test"]:
        full = suitegen.pick_evenly(windows[split], min(FULL[split], len(windows[split])))
        plan[f"rkt-{split}-full"] = full
        plan[f"rkt-{split}-lite"] = suitegen.pick_evenly(full, min(LITE[split], len(full)))
    return plan


def plan_from_manifest(manifest):
    by_id = {r["name"]: r for r in load_pool()}
    plan = {}
    for suite, entries in manifest.items():
        missing = [e["id"] for e in entries if e["id"] not in by_id]
        if missing:
            sys.exit(f"{suite}: manifest ids {missing} not in raw data — upstream drifted "
                     f"(re-fetch the recorded version, or --redeal deliberately)")
        plan[suite] = [prep(dict(by_id[e["id"]])) for e in entries]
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

    counts = ", ".join(f"{s}={len(plan[f'rkt-{s}-full'])}" for s in ["train", "val", "test"])
    record = {}
    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        for size in ["full", "lite"]:
            suite = f"rkt-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, r in enumerate(plan[suite], 1):
                sha = suitegen.task_sha(*task_files(r))
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": r["name"], "sha": sha})
                add_task(w, f"t{i}", r)
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(),
                                        size_u=size.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "multipl-e-humaneval-rkt", record)


if __name__ == "__main__":
    main()
