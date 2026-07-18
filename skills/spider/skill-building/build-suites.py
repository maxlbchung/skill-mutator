#!/usr/bin/env python3
"""Build the spider-{train,val,test}-medium suites from Spider 1.0 (dev split).

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (blocklist + gold checks +
                                      # split) and rewrite the manifest — an explicit act

The manifest (skill-building/suite-manifest.json, committed) records the OUTCOME of the
curation — which instances, in which suite, in what order, with content hashes and the
recorded hardness — so anyone can clone the repo, re-download the raw data, and rebuild
the exact suites without re-running selection; drifted upstream data fails loudly.

Source: Spider 1.0 (Yu et al., EMNLP 2018), CC-BY-SA-4.0. The corrected distribution
`spider.zip` (Google Drive id 1403EGqzIDoHMdQF4c9Bkyl7dZLZ5Wt6J, dated 2024-09-11) linked
from yale-lily.github.io/spider, extracted to data/spider_data/ (gitignored):

    python -m gdown 1403EGqzIDoHMdQF4c9Bkyl7dZLZ5Wt6J -O data/spider.zip
    python -c "import zipfile; zipfile.ZipFile('data/spider.zip').extractall('data')"

The pool is the 1,034 dev questions (each carries a pre-parsed `sql` dict). This build:

  - EXCLUDES the `wta_1` database (105 MB — every other dev db is <0.4 MB; the grader
    ships one copy of each used db per suite, so one giant db would dominate the tree)
    and filters to hardness == `extra` (the HARDEST tier only) via the vendored official
    classifier (spider_hardness.eval_hardness over the parsed `sql`). Extra-only because a
    Haiku 4.5 pilot (this suite's first seed eval) saturated the easier tiers — seed solved
    ≈1.00 medium / ≈0.85 hard / ≈0.65 extra — so only extra leaves the loop headroom to
    climb. 164 of 1,034 survive, over 15 databases;
  - gives every instance a STABLE id = sha1(db_id\0question\0gold_query)[:12] (content,
    never a list position), which also dedupes exact-duplicate rows;
  - VERIFIES every pooled instance with the real grader: the gold query must execute and
    score solved=1.0 against the shipped database (a gold that errors or mismatches means
    db/annotation drift) — failures are dropped AND recorded in
    skill-building/task-blocklist.json (suitegen.record_faulty), alongside instances
    flagged by the LLM spec audit (audit-tasks.mjs) or by hand; blocklisted ids are
    excluded from the pool before splitting, permanently;
  - splits 1:1:3 via suitegen.split_hashed_trainval: the TEST window is a sha256 shuffle
    of the stable id cut exactly as split_hashed cuts it, so test membership never moves
    when train/val are re-cut; the train+val remainder is dealt round-robin 1:1 by salted
    sha256 (all instances now share one hardness, so the covariate is constant and the
    deal reduces to a balanced hash split). "Medium" names the suite SIZE (20/20/60), not
    the hardness — the content is extra-hard; val matches train in size because it gates
    KEEP/REJECT every round.

Each suite ships the SQLite databases its tasks reference under <suite>/databases/ (one
file per db, shared across that suite's tasks) — the grader opens them read-only. The
whole eval/ tree is rebuildable from this script alone (fixtures, the schema the agent
sees, suite.md prose, and the grader copied from skill-building/run-eval.py — the source
of truth). eval/ and data/ are gitignored; the manifest makes the build reproducible.
"""

import importlib.util
import json
import os
import shutil
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402
import spider_hardness  # noqa: E402  (vendored, committed next to this file)

DATA = os.path.join(HERE, "data", "spider_data")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

RATIO = (1, 1, 3)
MEDIUM = {"train": 20, "val": 20, "test": 60}
HARDNESS_ORD = {"medium": 0, "hard": 1, "extra": 2}
KEEP_HARDNESS = {"extra"}  # extra-hard ONLY: a Haiku 4.5 pilot saturated medium (seed solved
                           # 1.00) and hard (~0.85); measured headroom lives only in extra (~0.65)
EXCLUDE_DB = {"wta_1"}  # 105 MB; all other dev dbs are <0.4 MB

PROMPT = (
    "Task {tid}: schema.sql describes a SQLite database (CREATE TABLE statements plus a "
    "few sample rows per table, shown as comments); question.txt poses one question about "
    "that data. Write a SINGLE SQLite SELECT query answering the question and save just "
    "the query — no prose, no markdown fences — to output/query.sql. Grading executes it "
    "against the database read-only and compares its result rows to a reference query's: "
    "column order does not matter, and row order matters only if the reference query is "
    "sorted (ORDER BY). Return exactly the rows the question asks for."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — Spider 1.0 text-to-SQL ({split_u} split, extra-hard · medium tier)

Source: Spider 1.0 (Yu et al., EMNLP 2018; CC-BY-SA-4.0), the corrected `spider.zip`
distribution (Google Drive id 1403EGqzIDoHMdQF4c9Bkyl7dZLZ5Wt6J, 2024-09-11) from
yale-lily.github.io/spider. Pool: the 1,034 development questions, EXCLUDING the `wta_1`
database (105 MB vs <0.4 MB for every other dev db) and filtered to Spider hardness ==
`extra` (the HARDEST tier only) via the official classifier (vendored
spider_hardness.eval_hardness over each question's pre-parsed `sql`). Extra-only because a
Haiku 4.5 pilot (this suite's first seed eval) saturated the easier tiers — seed solved
≈1.00 medium / ≈0.85 hard / ≈0.65 extra — so only extra leaves the loop headroom. 164 of
1,034 survive, over 15 databases; each is gold-checked at build time (its reference query
must execute and score solved=1.0 against the shipped database). Instances recorded in
skill-building/task-blocklist.json (gold-check failures, LLM spec-audit flags, manual
autopsies — each entry carries its reason) are excluded from the pool before splitting.

Selection is deterministic: split 1:1:3 train:val:test ({counts}) via
suitegen.split_hashed_trainval — the test window is a sha256 shuffle of the stable id
(sha1 of db_id + question + gold query), cut exactly as split_hashed cuts it, so test
membership is fixed independent of the train/val boundary; the train+val remainder is
dealt round-robin 1:1 by salted sha256 (all instances share one hardness now, so the
covariate is constant and the deal reduces to a balanced hash split). "Medium" names the
suite SIZE (20/20/60), not the hardness — the content is extra-hard; val matches train in
size because it gates KEEP/REJECT every round. Splits share database schemas (an
instance-level split of one pool), which is fine for a general SQL-authoring skill.
Contamination note: Spider dev has been public since 2018 and predates every candidate
subject model's cutoff, so absolute scores may be memorization-inflated and this test
split is NOT post-cutoff (no chronology exists to make it so); the loop's metric is the
skill-vs-baseline delta on identical tasks. Intended worker tier: haiku — measured seed
solved ≈0.60-0.67 on this extra-only pool (medium and hard were saturated), so there is
real headroom here for the skill to move.

The grader (run-eval.py) opens databases/<db_id>.sqlite READ-ONLY and executes both the
gold and the predicted query.sql under a watchdog timeout + row cap: `execution_f1` =
row-multiset F1 between the two result sets (columns compared order-independently, cell
types normalised) — continuous partial credit; `solved` = 1.0 iff the predicted result
exactly matches gold (ordered when the gold query is sorted, else as a multiset), i.e.
Spider execution accuracy. A missing, empty, non-executable, timed-out, or over-large
deliverable scores 0.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""


def load_grader():
    spec = importlib.util.spec_from_file_location("spider_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def stable_id(r):
    import hashlib
    key = f"{r['db_id']}\x00{r['question']}\x00{r['query']}".encode("utf-8")
    return hashlib.sha1(key).hexdigest()[:12]


def db_path(db_id):
    return os.path.join(DATA, "database", db_id, db_id + ".sqlite")


def _fmt_val(v):
    if v is None:
        return "NULL"
    s = str(v).replace("\n", " ").replace("\r", " ")
    if isinstance(v, str):
        s = s.strip()
        if len(s) > 60:
            s = s[:57] + "..."
        return "'" + s.replace("'", "''") + "'"
    return s


def schema_sql(db_id):
    """CREATE TABLE DDL + up to 3 sample rows per table (as comments) — what the agent
    sees. Deterministic for the pinned db file (table scan is rowid order); schema.sql is
    hashed into the task, so any db-content drift that changes it fails the manifest."""
    conn = sqlite3.connect(db_path(db_id))
    conn.text_factory = lambda b: b.decode("utf-8", "replace")
    cur = conn.cursor()
    tables = [r[0] for r in cur.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    parts = [f"-- SQLite database: {db_id}", ""]
    for t in tables:
        ddl = cur.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone()[0]
        parts.append(ddl.strip().rstrip(";") + ";")
        cols = [c[1] for c in cur.execute(f'PRAGMA table_info("{t}")')]
        rows = cur.execute(f'SELECT * FROM "{t}" LIMIT 3').fetchall()
        if rows:
            parts.append(f"-- sample rows ({', '.join(cols)}):")
            for row in rows:
                parts.append("--   " + ", ".join(_fmt_val(v) for v in row))
        parts.append("")
    conn.close()
    return "\n".join(parts).strip() + "\n"


def task_files(r):
    order_matters = "order by" in r["query"].lower()
    model_files = {
        "question.txt": r["question"].strip() + "\n",
        "schema.sql": schema_sql(r["db_id"]),
    }
    grader_files = {"gold.json": {
        "db_id": r["db_id"],
        "gold_sql": r["query"],
        "order_matters": order_matters,
    }}
    return model_files, grader_files


def load_pool():
    with open(os.path.join(DATA, "dev.json"), encoding="utf-8") as f:
        dev = json.load(f)
    pool, seen = [], set()
    for r in dev:
        if r["db_id"] in EXCLUDE_DB:
            continue
        h = spider_hardness.eval_hardness(r["sql"])
        if h not in KEEP_HARDNESS:
            continue
        rid = stable_id(r)
        if rid in seen:
            continue
        seen.add(rid)
        pool.append({"id": rid, "db_id": r["db_id"], "question": r["question"],
                     "query": r["query"], "hardness": h})
    print(f"pool: {len(pool)} instances over {len(set(r['db_id'] for r in pool))} databases "
          f"(hardness {sorted(KEEP_HARDNESS)} only, {sorted(EXCLUDE_DB)} excluded)")
    pool.sort(key=lambda r: r["id"])
    return pool


def verify_pool(pool, grader, skill_dir):
    """Gold must execute and score solved=1.0 against the shipped db. Drop anything else
    and record it in the task blocklist so future builds exclude it up front."""
    kept, dropped = [], []
    for r in pool:
        order_matters = "order by" in r["query"].lower()
        _, solved, summ = grader.grade(db_path(r["db_id"]), r["query"], r["query"], order_matters)
        if solved != 1.0:
            dropped.append((r["id"], f"gold not self-consistent: {summ}"))
        else:
            kept.append(r)
    for rid, why in dropped:
        print(f"  DROP id {rid}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "spider", [
            {"id": rid, "source": "gold-check", "reason": why} for rid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    return kept


def compute_plan(grader, skill_dir):
    """The SELECTION: blocklist-filter, gold-verify, split, tier. Runs only on --redeal or
    a first build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["id"], suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, grader, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["id"], ratio=RATIO, key=lambda r: HARDNESS_ORD[r["hardness"]])))
    print("splits: " + ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]))
    plan = {}
    for split in ["train", "val", "test"]:
        plan[f"spider-{split}-medium"] = suitegen.pick_evenly(windows[split], MEDIUM[split])
    return plan


def plan_from_manifest(manifest):
    """Rebuild exactly the recorded selection — no re-filtering, no re-split; a recorded id
    missing from the raw data is a hard error (upstream drift)."""
    by_id = {r["id"]: r for r in load_pool()}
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
        plan = plan_from_manifest(manifest["suites"])

    counts = ", ".join(f"{s}={len(plan[f'spider-{s}-medium'])}" for s in ["train", "val", "test"])
    record = {}
    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        suite = f"spider-{split}-medium"
        sdir = os.path.join(EVAL, suite)
        dbdir = os.path.join(sdir, "databases")
        if os.path.isdir(dbdir):
            shutil.rmtree(dbdir)
        w = suitegen.SuiteWriter(sdir)
        record[suite] = []
        used_dbs = set()
        for i, r in enumerate(plan[suite], 1):
            model_files, grader_files = task_files(r)
            sha = suitegen.task_sha(model_files, grader_files)
            if manifest is not None:
                suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
            record[suite].append({"id": r["id"], "sha": sha, "db_id": r["db_id"], "hardness": r["hardness"]})
            w.add_task(
                f"t{i}", PROMPT.format(tid=f"t{i}"),
                model_files=model_files,
                grader_files=grader_files,
                required=["query.sql"],
                meta={"source_id": r["id"], "db_id": r["db_id"], "hardness": r["hardness"],
                      "order_matters": grader_files["gold.json"]["order_matters"]},
            )
            used_dbs.add(r["db_id"])
        w.finish()
        os.makedirs(dbdir, exist_ok=True)
        for db_id in sorted(used_dbs):
            shutil.copyfile(db_path(db_id), os.path.join(dbdir, db_id + ".sqlite"))
        print(f"  {suite}: {len(used_dbs)} databases copied")
        shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
        with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "spider", record)


if __name__ == "__main__":
    main()
