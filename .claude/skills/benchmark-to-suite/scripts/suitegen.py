#!/usr/bin/env python3
"""Reusable machinery for converting an external benchmark into a skill + eval suites.

Two roles:
  1. Library — imported by a bespoke skills/<name>/skill-building/build-suites.py adapter
     (the only per-benchmark code you write). See SKILL.md for the workflow.
  2. Scaffold CLI — lays out the whole skill skeleton with templates:
       python suitegen.py scaffold skills/<name> [--prefix <name>] [--grader run-program|match-json]
     Creates SIX suites: {train,val,test} x {lite,full}, named <prefix>-<split>-<size>.
     Splits hold disjoint instances at a 2:1:7 train:val:test ratio; lite is a nested
     subset of full (same split, fewer tasks) so lite scores predict full.

Everything here is deterministic by construction: no RNG, no timestamps. Suite selection
must be reproducible from the raw data alone.
"""

import hashlib
import io
import json
import os
import pickle
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# ─── decoding helpers ────────────────────────────────────────────────────────────────────────────

class PrimitiveOnlyUnpickler(pickle.Unpickler):
    """Unpickler that refuses every global, so only primitive types (str/bytes/int/float/
    list/dict/tuple/set/bool/None) can be reconstructed — safe on untrusted data."""

    def find_class(self, module, name):
        raise pickle.UnpicklingError(f"blocked global: {module}.{name}")


def safe_unpickle_primitives(blob):
    return PrimitiveOnlyUnpickler(io.BytesIO(blob)).load()


def decode_b64_zlib_pickle_json(raw):
    """The LiveCodeBench compressed-field chain: try plain JSON first, else
    base64 → zlib → primitives-only pickle → JSON."""
    import base64
    import zlib
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        blob = zlib.decompress(base64.b64decode(raw.encode("utf-8")))
        return json.loads(safe_unpickle_primitives(blob))


# ─── deterministic selection ─────────────────────────────────────────────────────────────────────

def pick_evenly(bucket, n):
    """Evenly spaced deterministic sample of n items from an ALREADY-SORTED list.
    Sort your bucket by a stable key (e.g. (date, id)) before calling."""
    assert len(bucket) >= n, f"bucket has {len(bucket)} < {n}"
    if n == 0:
        return []
    step = len(bucket) / n
    return [bucket[int(i * step)] for i in range(n)]


def _windows(items, ratio):
    total = sum(ratio)
    n = len(items)
    a = round(n * ratio[0] / total)
    b = a + round(n * ratio[1] / total)
    return items[:a], items[a:b], items[b:]


def shuffle_hashed(items, id_of):
    """Deterministic shuffle: order items by the sha256 of their STABLE id (an id carried by
    the instance itself — never a list position). Reproducible from the raw data alone, no
    RNG or seed, and uncorrelated with date, difficulty, topic, or dataset order."""
    return sorted(items, key=lambda it: hashlib.sha256(str(id_of(it)).encode("utf-8")).hexdigest())


def split_hashed(items, id_of, ratio=(2, 1, 7)):
    """DEFAULT splitter. Partition into disjoint (train, val, test) at the given ratio,
    assigning instances pseudo-randomly via shuffle_hashed. Contiguous windows over any
    meaningful order (date, id, source section) turn drift along that order into a
    systematic difficulty bias between splits; a hash order makes the splits exchangeable
    draws of the same distribution. Deterministic; splits are disjoint."""
    return _windows(shuffle_hashed(items, id_of), ratio)


def split_hashed_trainval(items, id_of, ratio=(2, 1, 7), salt="tv1", key=None):
    """split_hashed with the train/val boundary drawn INDEPENDENTLY of the test boundary.
    The test window is cut exactly as split_hashed cuts it, so re-cutting train/val can
    never move an instance into or out of test. The train+val remainder is re-ordered by
    (key(item), salted sha256 of id) and dealt round-robin at the train:val ratio:
    with key=None that is a fresh deterministic draw independent of the first shuffle;
    with key = a covariate carried by the raw data (difficulty label, measured floor),
    adjacent items go alternately to train and val, so both splits carry matched profiles
    of that covariate — one hash order cut into two contiguous windows is a single draw
    that can (and did) land train and val at visibly different difficulty. pick_evenly
    over the key-ordered results keeps the balance at any tier size; when key is given
    the test window is likewise re-ordered (membership UNCHANGED) so test tiers come out
    covariate-stratified too."""
    train_w, val_w, test_w = split_hashed(items, id_of, ratio)

    def order(it):
        salted = hashlib.sha256(f"{salt}:{id_of(it)}".encode("utf-8")).hexdigest()
        return (key(it), salted) if key else salted

    tv = sorted(train_w + val_w, key=order)
    cycle = ratio[0] + ratio[1]
    train = [it for i, it in enumerate(tv) if i % cycle < ratio[0]]
    val = [it for i, it in enumerate(tv) if i % cycle >= ratio[0]]
    if key:
        test_w = sorted(test_w, key=order)
    ids = [{str(id_of(it)) for it in part} for part in (train, val, test_w)]
    assert all(len(s) == len(p) for s, p in zip(ids, (train, val, test_w))), "duplicate stable ids"
    assert not (ids[0] & ids[1]) and not ((ids[0] | ids[1]) & ids[2]), "splits overlap"
    return train, val, test_w


def split_chrono(items, ratio=(2, 1, 7)):
    """Partition an ALREADY-SORTED list (oldest first) into contiguous (train, val, test)
    windows at the given ratio; test gets the NEWEST instances. Only for still-live
    benchmarks where the test split must isolate post-cutoff instances for contamination
    resistance — otherwise use split_hashed, which balances difficulty across splits.
    Deterministic; windows are disjoint."""
    return _windows(items, ratio)


def cap_tests(tests, max_tests=25, max_bytes=2_000_000, size_of=None):
    """Keep tests in order up to the count/size budget (always keeps the first one).
    Returns (kept, total). Caller should log kept/total — silent truncation reads as
    full coverage. size_of(test) defaults to len of input+output string fields."""
    if size_of is None:
        size_of = lambda t: len(str(t.get("input", ""))) + len(str(t.get("output", "")))
    kept, size = [], 0
    for t in tests:
        cost = size_of(t)
        if kept and (len(kept) >= max_tests or size + cost > max_bytes):
            break
        kept.append(t)
        size += cost
    return kept, len(tests)


# ─── suite writing ───────────────────────────────────────────────────────────────────────────────

_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")  # mirror of scripts/eval/suite.js validateTaskId


class SuiteWriter:
    """Accumulates tasks for one suite dir; writes fixtures immediately and tasks.jsonl on
    finish(). model_files are the ONLY files the agent sees (they become tasks.jsonl `inputs`);
    grader_files (answer keys, hidden tests) live in fixtures/ but are never declared as inputs."""

    def __init__(self, suite_dir, wipe=True):
        self.suite_dir = suite_dir
        self.fixtures = os.path.join(suite_dir, "fixtures")
        self.rows = []
        if wipe and os.path.isdir(self.fixtures):
            shutil.rmtree(self.fixtures)
        os.makedirs(self.fixtures, exist_ok=True)

    def add_task(self, tid, prompt, model_files, grader_files, required, meta=None):
        assert _ID_RE.match(tid) and "__" not in tid, f"bad task id: {tid}"
        assert not any(n in model_files for n in grader_files), "a file can't be both model-visible and grader-only"
        fdir = os.path.join(self.fixtures, tid)
        os.makedirs(fdir)
        for name, text in model_files.items():
            assert isinstance(text, str), f"model file {name} must be text"
            self._write(fdir, name, text)
        for name, blob in grader_files.items():
            self._write(fdir, name, blob if isinstance(blob, str) else json.dumps(blob))
        if meta is not None:
            self._write(fdir, "meta.json", json.dumps(meta, indent=2))
        self.rows.append({"id": tid, "prompt": prompt, "inputs": list(model_files), "required": list(required)})
        print(f"  {os.path.basename(self.suite_dir)}/{tid}: " + (json.dumps(meta) if meta else "ok"))

    @staticmethod
    def _write(fdir, name, text):
        with open(os.path.join(fdir, name), "w", encoding="utf-8", newline="\n") as f:
            f.write(text)

    def finish(self):
        with open(os.path.join(self.suite_dir, "tasks.jsonl"), "w", encoding="utf-8", newline="\n") as f:
            for row in self.rows:
                f.write(json.dumps(row) + "\n")
        print(f"{os.path.basename(self.suite_dir)}: {len(self.rows)} tasks written")


# ─── scaffold CLI ────────────────────────────────────────────────────────────────────────────────

# Six suites per skill: {train,val,test} x {lite,full}. The harness accepts
# split: train|test|val (scripts/eval/suite.js).
SPLITS = [("train", "train"), ("val", "val"), ("test", "test")]
SIZES = ["lite", "full"]

SUITE_MD = """---
name: @SUITE@
split: "@SPLIT@"
runner: ["python", "run-eval.py"]
---

# @SUITE@ — TODO one-line description (@SPLITU@ split, @SIZE@ size)

TODO provenance: source benchmark + version, subset filter, deterministic selection rule
(hash-shuffled split assignment via suitegen.split_hashed — or split_chrono with a
contamination note if the test split must hold the newest / post-cutoff instances), and
what the grader scores (name the continuous partial-credit test and the all-or-nothing one).
Splits are disjoint at a 2:1:7 train:val:test ratio; the lite suite is a nested subset of
the full one (same split, fewer tasks) — use lite while iterating, full for final
numbers.

This prose is human-only — it is never sent to the model. The per-task build instruction lives
in tasks.jsonl; the capability lives in the skill under evaluation.
"""

SEED_SKILL_MD = """---
name: @NAME@
description: TODO one-line capability description (what the agent produces, not the benchmark name).
---

# @NAME@

TODO seed content — general capability only. No benchmark names, no task I/O specifics
(deliverable paths/formats belong in the tasks.jsonl prompt), nothing the model would do
anyway: seed only non-obvious leverage, in whatever form carries it best. A skill is a
directory, not a list of steps — SKILL.md can stay tiny and lean on sibling files
(scripts, references, examples) that ship with the skill; add a file only when it earns
its tokens. The loop evolves whatever you seed.
"""

ADAPTER = '''#!/usr/bin/env python3
# Build the @PREFIX@-{train,val,test}-{lite,full} suites from TODO-benchmark.
# Deterministic: no RNG, no dates. Raw downloads go in data/ (gitignored via
# skills/*/skill-building/data/) — record the exact source URL + version here so the
# build is reproducible.

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))

# Tasks per suite, honoring the 2:1:7 train:val:test ratio at both sizes: lite ~30 tasks
# total; the full build targets a size tier — small ~50, medium ~100, large ~200. Pick the
# largest tier the pool supports (a ~50 pool covers small, a ~100 pool covers medium). If the
# pool is smaller than even the small total, scale ALL counts down proportionally (keep the
# ratio) rather than exhausting one split.
TIERS = {
    "small":  {"train": 10, "val": 5,  "test": 35},
    "medium": {"train": 20, "val": 10, "test": 70},
    "large":  {"train": 40, "val": 20, "test": 140},
}
FULL = TIERS["large"]  # TODO: pick the tier by pool size
LITE = {"train": 6, "val": 3, "test": 21}

# TODO: load raw data, filter to the uniform subset one grader can score, and make sure every
# instance carries a STABLE id (dataset id, source path — never a list position).
items = []  # TODO

# split_hashed assigns instances to splits by a deterministic hash shuffle of their stable
# ids — difficulty-balanced across splits in expectation. Use suitegen.split_chrono (over a
# date-sorted pool) ONLY for a still-live benchmark whose test split must isolate the
# newest / post-cutoff instances.
windows = dict(zip(["train", "val", "test"], suitegen.split_hashed(items, id_of=lambda it: it["id"])))  # TODO stable id

for split in ["train", "val", "test"]:
    full = suitegen.pick_evenly(windows[split], FULL[split])   # apply difficulty quotas here
    lite = suitegen.pick_evenly(full, LITE[split])             # lite NESTS inside full
    for size, chosen in [("full", full), ("lite", lite)]:
        w = suitegen.SuiteWriter(os.path.join(EVAL, f"@PREFIX@-{split}-{size}"))
        for i, inst in enumerate(chosen, 1):
            pass
            # kept, total = suitegen.cap_tests(all_tests_of(inst))
            # w.add_task(
            #     f"t{i}", PROMPT.format(...),
            #     model_files={"question.txt": statement},          # what the agent sees
            #     grader_files={"tests.json": {"tests": kept}},     # answer key — never an input
            #     required=["solution.py"],
            #     meta={"source_id": ..., "tests_kept": len(kept), "tests_available": total},
            # )
        w.finish()
'''


def scaffold(skill_dir, prefix, grader):
    name = os.path.basename(os.path.normpath(skill_dir))
    prefix = prefix or name
    grader_src = os.path.join(HERE, "graders", grader + ".py")
    assert os.path.exists(grader_src), f"unknown grader template: {grader}"
    made = []

    def put(rel, content):
        p = os.path.join(skill_dir, rel)
        if os.path.exists(p):
            return
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
        made.append(rel)

    put("SKILL.md", SEED_SKILL_MD.replace("@NAME@", name))
    put(os.path.join("skill-building", "build-suites.py"), ADAPTER.replace("@PREFIX@", prefix))
    os.makedirs(os.path.join(skill_dir, "skill-building", "data"), exist_ok=True)
    for split, split_fm in SPLITS:
        for size in SIZES:
            suite = f"{prefix}-{split}-{size}"
            put(os.path.join("eval", suite, "suite.md"),
                SUITE_MD.replace("@SUITE@", suite).replace("@SPLIT@", split_fm)
                        .replace("@SPLITU@", split.upper()).replace("@SIZE@", size.upper()))
            dst = os.path.join(skill_dir, "eval", suite, "run-eval.py")
            if not os.path.exists(dst):
                shutil.copyfile(grader_src, dst)
                made.append(os.path.join("eval", suite, "run-eval.py"))

    print(f"scaffolded {skill_dir}:")
    for rel in made:
        print("  +", rel)
    print("next: fill TODOs in skill-building/build-suites.py, run it, edit suite.md prose,")
    print("      add the six suites to config.json, then smoke.py + validate.mjs (see SKILL.md)")


def main():
    args = sys.argv[1:]
    if len(args) < 2 or args[0] != "scaffold":
        sys.exit("usage: python suitegen.py scaffold <skill-dir> [--prefix <name>] [--grader run-program|match-json]")
    opt = {"--grader": "run-program", "--prefix": None}
    skill_dir, rest = args[1], args[2:]
    for i in range(0, len(rest), 2):
        opt[rest[i]] = rest[i + 1]
    scaffold(skill_dir, opt["--prefix"], opt["--grader"])


if __name__ == "__main__":
    main()
