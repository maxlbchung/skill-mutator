#!/usr/bin/env python3
"""Reusable machinery for converting an external benchmark into a skill + eval suites.

Two roles:
  1. Library — imported by a bespoke skills/<name>/skill-building/build-suites.py adapter
     (the only per-benchmark code you write). See SKILL.md for the workflow.
  2. Scaffold CLI — lays out the whole skill skeleton with templates:
       python suitegen.py scaffold skills/<name> [--prefix <name>] [--grader run-program|match-json]
     Creates SIX suites: {train,val,test} x {lite,full}, named <prefix>-<split>-<size>.
     Splits hold disjoint instances at a 1:1:3 train:val:test ratio (val must carry as
     much decision signal as train — it gates KEEP/REJECT every round); lite is a nested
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


def split_hashed(items, id_of, ratio=(1, 1, 3)):
    """DEFAULT splitter. Partition into disjoint (train, val, test) at the given ratio,
    assigning instances pseudo-randomly via shuffle_hashed. Contiguous windows over any
    meaningful order (date, id, source section) turn drift along that order into a
    systematic difficulty bias between splits; a hash order makes the splits exchangeable
    draws of the same distribution. Deterministic; splits are disjoint."""
    return _windows(shuffle_hashed(items, id_of), ratio)


def split_hashed_trainval(items, id_of, ratio=(1, 1, 3), salt="tv1", key=None):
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


def split_grouped(items, id_of, group_of, ratio=(1, 1, 3)):
    """split_hashed at GROUP level: whole groups (source table, database, repo, paraphrase
    family) are dealt to (train, val, test), so nothing sharing a group can straddle two
    splits. The ratio applies to the number of groups, not items. Within a split, items are
    interleaved across groups — every group's first item, then every group's second, … (both
    orders by sha256) — so a prefix of the window spans as many distinct groups as possible.
    Deterministic."""
    by_group = {}
    for it in shuffle_hashed(items, id_of):
        by_group.setdefault(str(group_of(it)), []).append(it)
    windows = _windows(shuffle_hashed(list(by_group), lambda g: g), ratio)
    out = []
    for groups in windows:
        depth = max((len(by_group[g]) for g in groups), default=0)
        out.append([by_group[g][i] for i in range(depth) for g in groups if i < len(by_group[g])])
    assert_disjoint(out, group_of, "group")
    return tuple(out)


def assert_disjoint(windows, key_of, label="key"):
    """Hard-fail when any two splits share a key (a leaked id, group, database, repo, …)."""
    seen = {}
    for i, items in enumerate(windows):
        for k in {str(key_of(it)) for it in items}:
            assert seen.setdefault(k, i) == i, f"{label} {k!r} is in two splits"


def split_chrono(items, ratio=(1, 1, 3)):
    """Partition an ALREADY-SORTED list (oldest first) into contiguous (train, val, test)
    windows at the given ratio; test gets the NEWEST instances. Only for still-live
    benchmarks where the test split must isolate post-cutoff instances for contamination
    resistance — otherwise use split_hashed, which balances difficulty across splits.
    Deterministic; windows are disjoint."""
    return _windows(items, ratio)


def cap_tests(tests, max_tests=20, max_bytes=10_000_000, max_test_bytes=3_000_000, size_of=None):
    """Bound a task's hidden tests: skip any single test over max_test_bytes, then keep up to
    max_tests spread evenly over the size order (the smallest AND the largest that fits), fewer
    if their total would pass max_bytes. Returns (kept in original order, total available).
    Pass HIDDEN tests only — samples the agent can read are not a test — and drop the instance
    when too few survive: large-input problems are the ones that lose tests here. Log
    kept/total; silent truncation reads as full coverage. size_of(test) defaults to len of the
    input+output string fields."""
    if size_of is None:
        size_of = lambda t: len(str(t.get("input", ""))) + len(str(t.get("output", "")))
    sizes = [size_of(t) for t in tests]
    order = sorted((i for i, c in enumerate(sizes) if c <= max_test_bytes), key=lambda i: (sizes[i], i))
    for n in range(min(max_tests, len(order)), 0, -1):
        # n evenly spaced ranks ending at the largest; n == 1 keeps just the largest
        pick = [order[len(order) - 1 - round(j * (len(order) - 1) / max(1, n - 1))] for j in range(n)]
        if sum(sizes[i] for i in pick) <= max_bytes:
            return [tests[i] for i in sorted(pick)], len(tests)
    return [], len(tests)


# ─── task-quality registry ───────────────────────────────────────────────────────────────────────

def blocklist_path(skill_dir):
    return os.path.join(skill_dir, "skill-building", "task-blocklist.json")


def load_blocklist(skill_dir):
    """Registry of faulty benchmark instances (committed, human-editable):
    skills/<name>/skill-building/task-blocklist.json. Keys are STABLE source ids — the same
    ids the splitters hash, never per-suite t-numbers. Builders must pass every pool through
    apply_blocklist BEFORE splitting, so a recorded instance is never dealt into a suite
    again. Entries come from the build-time gold check (source "gold-check"), the LLM spec
    audit (audit-tasks.mjs, source "llm-audit"), or by hand (source "manual"); delete an
    entry to re-admit the instance on the next build."""
    path = blocklist_path(skill_dir)
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        return {str(e["id"]): e for e in json.load(f).get("entries", [])}


def record_faulty(skill_dir, benchmark, entries):
    """Idempotently merge entries ({id, source, reason, ...extras}) into the registry. An id
    already present is left untouched — first diagnosis wins; delete the entry by hand to
    re-open — so re-running a build or audit never duplicates or clobbers. New entries are
    stamped with today's date (registry metadata for humans; suite content stays fully
    deterministic — builds depend only on the committed registry state). Returns the number
    of entries actually added."""
    import datetime
    path = blocklist_path(skill_dir)
    data = {"benchmark": benchmark, "entries": []}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    known = {str(e["id"]) for e in data["entries"]}
    fresh = [dict(e, id=str(e["id"]), date=datetime.date.today().isoformat())
             for e in entries if str(e["id"]) not in known]
    if fresh:
        data["entries"] = sorted(data["entries"] + fresh, key=lambda e: (e["source"], e["id"]))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, indent=1)
            f.write("\n")
    return len(fresh)


def apply_blocklist(pool, id_of, bl):
    """Drop blocklisted instances from a pool, loudly — silent exclusion would read as a
    smaller dataset. Call before splitting."""
    kept = []
    for it in pool:
        entry = bl.get(str(id_of(it)))
        if entry:
            print(f"  BLOCKLISTED id {id_of(it)} ({entry['source']}): {entry['reason']}")
        else:
            kept.append(it)
    return kept


# ─── suite manifest (the recorded selection) ─────────────────────────────────────────────────────
#
# eval/ trees are gitignored, so without a record the curated OUTPUT of a build — which
# instances were selected, how they were dealt into splits and tiers, in what order — exists
# only as a process to re-run. skill-building/suite-manifest.json (committed) writes that
# outcome down: {suite_name: [entry, ...]} in task order (entry k builds t{k+1}), each entry
# {"id": <stable source id>, "sha": <task content hash>, ...adapter extras (deal covariates
# like before_pass_rate, per-table question picks)}. Builders REPRODUCE the manifest by
# default — no blocklist filtering, no gold re-check, no re-split, and a missing id or a sha
# mismatch is a hard error (upstream data drifted; the rebuild would not be our suites).
# Re-dealing (new ratio, new blocklist entries) is the explicit act `build-suites.py
# --redeal`, which recomputes the selection and rewrites the manifest. The manifest is
# byte-stable across identical re-deals so git diffs show only real selection changes.

def manifest_path(skill_dir):
    return os.path.join(skill_dir, "skill-building", "suite-manifest.json")


def load_manifest(skill_dir):
    """Full manifest doc {"benchmark", "extra"?, "suites"} or None if never dealt."""
    path = manifest_path(skill_dir)
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_manifest(skill_dir, benchmark, suites, extra=None):
    """suites: {suite_name: [entry dicts with "id" (+ adapter extras)]}, in task order.
    extra: adapter-level facts of the deal (window counts, pool span) that prose needs and
    a manifest-mode rebuild cannot recompute."""
    doc = {"benchmark": benchmark, **({"extra": extra} if extra else {}), "suites": suites}
    with open(manifest_path(skill_dir), "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, indent=1)
        f.write("\n")
    print(f"manifest: {sum(len(v) for v in suites.values())} task slots recorded "
          f"in {os.path.relpath(manifest_path(skill_dir))}")


def task_sha(model_files, grader_files):
    """Content hash of one task as the solver and grader see it (meta excluded)."""
    h = hashlib.sha256()
    for name in sorted({**model_files, **grader_files}):
        blob = {**model_files, **grader_files}[name]
        h.update(name.encode("utf-8"))
        h.update((blob if isinstance(blob, str) else json.dumps(blob, sort_keys=True)).encode("utf-8"))
    return h.hexdigest()[:12]


def check_manifest_entry(suite, tid, entry, sha):
    """Hard-fail on content drift when rebuilding from a manifest."""
    if entry.get("sha") and entry["sha"] != sha:
        sys.exit(f"{suite}/{tid}: content hash {sha} != manifest {entry['sha']} — upstream "
                 f"data changed under id {entry['id']}; refusing to ship a drifted rebuild "
                 f"(re-fetch the recorded data version, or --redeal deliberately)")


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


def write_gold(suite_dir, tid, deliverable, text):
    """Save a task's reference solution where validate.mjs looks for it:
    skills/<name>/skill-building/data/gold/<suite>/<tid>/<deliverable>. data/ is gitignored and
    outside eval/, so a gold never enters a suite or its content hash."""
    suite_dir = os.path.abspath(suite_dir)
    d = os.path.join(suite_dir, "..", "..", "skill-building", "data", "gold", os.path.basename(suite_dir), tid)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, deliverable), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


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
Splits are disjoint at a 1:1:3 train:val:test ratio; the lite suite is a nested subset of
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

# Tasks per suite, honoring the 1:1:3 train:val:test ratio at both sizes: lite ~30 tasks
# total; the full build targets a size tier — small ~50, medium ~100, large ~200. Pick the
# largest tier the pool supports (a ~50 pool covers small, a ~100 pool covers medium). If the
# pool is smaller than even the small total, scale ALL counts down proportionally (keep the
# ratio) rather than exhausting one split.
TIERS = {
    "small":  {"train": 10, "val": 10, "test": 30},
    "medium": {"train": 20, "val": 20, "test": 60},
    "large":  {"train": 40, "val": 40, "test": 120},
}
FULL = TIERS["large"]  # TODO: pick the tier by pool size
LITE = {"train": 6, "val": 6, "test": 18}

# TODO: load raw data, filter to the uniform subset one grader can score, and make sure every
# instance carries a STABLE id (dataset id, source path — never a list position).
items = []  # TODO

# Faulty instances recorded by the gold check, the LLM spec audit (audit-tasks.mjs), or by
# hand are never dealt into a suite. See suitegen.load_blocklist.
SKILL = os.path.normpath(os.path.join(HERE, ".."))
items = suitegen.apply_blocklist(items, lambda it: it["id"], suitegen.load_blocklist(SKILL))  # TODO stable id

# TODO manifest flow (see skills/canitedit/skill-building/build-suites.py for the pattern):
# reproduce suitegen.load_manifest(SKILL) by default (check each task with suitegen.task_sha
# + check_manifest_entry); recompute the selection only under --redeal, then
# suitegen.write_manifest(SKILL, "<benchmark>", record). The manifest — not this script's
# split logic — is what makes a clone rebuild the exact committed suites.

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
            # kept, total = suitegen.cap_tests(hidden_tests_of(inst))  # never the visible samples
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
