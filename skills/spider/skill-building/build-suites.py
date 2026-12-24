#!/usr/bin/env python3
"""Build the spider-{train,val,test}-medium suites from Spider 1.0 (dev + train files).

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

The pool is all 9,693 questions of dev.json, train_spider.json and train_others.json (each
carries a pre-parsed `sql` dict). The three files share no database; dev alone could not
fill 20/20/60 once broken gold is removed and splits are cut by database. This build:

  - filters to hardness == `extra` (the HARDEST tier only) via the vendored official
    classifier (spider_hardness.eval_hardness over the parsed `sql`). Extra-only because a
    Haiku 4.5 pilot (this suite's first seed eval) saturated the easier tiers — seed solved
    ≈1.00 medium / ≈0.85 hard / ≈0.65 extra — so only extra leaves the loop headroom to
    climb. Databases over MAX_DB_BYTES are skipped: the grader ships one copy of each used
    db per suite, and three giants (up to 317 MB) would dominate the tree;
  - gives every instance a STABLE id = sha1(db_id\0question\0gold_query)[:12] (content,
    never a list position), which also dedupes exact-duplicate rows;
  - keeps only gold that defines ONE answer a solver can reach from question.txt and
    schema.sql (gold_error; every check is mechanical and recomputed from the raw data, so
    rejections are counted in the build log, not written to the blocklist):
      * it executes, returns rows, and is not just NULL, 0 or 1 (an empty gold scored 1.0
        for any query that returned nothing, and usually means a stray space or a wrong
        literal in the reference; a lone 0 or 1 is matched by chance), and has no repeated rows (whether to add DISTINCT would
        be a guess);
      * it names its columns (no SELECT *) and every joined table is linked by a condition
        (a forgotten ON pairs unrelated rows);
      * no LIMIT cut-off tie, at any nesting level, and no tie that leaves a sorted answer's
        row order open; no answer that changes when the tables are stored in reverse order
        (a bare column under GROUP BY / MAX takes an arbitrary row);
      * no ordering, MIN/MAX or range comparison over numbers or m/d/y dates stored as TEXT
        (they sort as '98' > '230', so a solver who casts correctly is marked wrong);
      * the sort direction does not contradict the question ("fewest" + DESC LIMIT 1), and a
        multi-row sorted gold is matched by a question that asks for an order;
      * every string literal appears verbatim in the question or in schema.sql;
  - keeps ONE question per distinct (database, whitespace/case-normalized gold SQL): Spider
    ships most queries with two paraphrases, which are the same task;
  - re-checks every survivor with the real grader (gold must score 1.0 on itself); failures
    are recorded in skill-building/task-blocklist.json (suitegen.record_faulty) next to
    instances flagged by the LLM spec audit (audit-tasks.mjs) or by hand; blocklisted ids
    are excluded from the pool before splitting, permanently;
  - splits 1:1:3 by DATABASE via suitegen.split_grouped, so no schema is seen in two splits.
    Databases that hold an identical populated table (ten share one Student table) or share
    a gold query count as one. Tasks are taken in the splitter's interleaved order, so each
    comes from a different database for as long as the split has unused ones. "Medium" names
    the suite SIZE (20/20/60), not the hardness — the content is extra-hard; val matches
    train in size because it gates KEEP/REJECT every round.

Each suite ships the SQLite databases its tasks reference under <suite>/databases/ (one
file per db, shared across that suite's tasks) — the grader opens them read-only. The
whole eval/ tree is rebuildable from this script alone (fixtures, the schema the agent
sees, suite.md prose, and the grader copied from skill-building/run-eval.py — the source
of truth). eval/ and data/ are gitignored; the manifest makes the build reproducible.
"""

import collections
import importlib.util
import json
import os
import re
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
SOURCES = ["dev.json", "train_spider.json", "train_others.json"]
KEEP_HARDNESS = {"extra"}  # extra-hard ONLY: a Haiku 4.5 pilot saturated medium (seed solved
                           # 1.00) and hard (~0.85); measured headroom lives only in extra (~0.65)
MAX_DB_BYTES = 5_000_000  # skips wta_1 (105 MB), soccer_1 (317 MB), baseball_1 (30 MB)

PROMPT = (
    "Task {tid}: schema.sql describes a SQLite database (CREATE TABLE statements plus a "
    "few sample rows per table, shown as comments, text values quoted exactly as stored); question.txt poses one question about "
    "that data. Write a SINGLE SQLite SELECT query answering the question and save just "
    "the query — no prose, no markdown fences — to output/query.sql. Grading executes it "
    "against the database read-only and compares its result rows to a reference query's: "
    "column order does not matter, and row order matters only if the reference query is "
    "sorted at its outermost level (ORDER BY). Return exactly the rows the question asks for."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — Spider 1.0 text-to-SQL ({split_u} split, extra-hard · medium tier)

Source: Spider 1.0 (Yu et al., EMNLP 2018; CC-BY-SA-4.0), the corrected `spider.zip`
distribution (Google Drive id 1403EGqzIDoHMdQF4c9Bkyl7dZLZ5Wt6J, 2024-09-11) from
yale-lily.github.io/spider. Pool: the questions of dev.json, train_spider.json and
train_others.json, EXCLUDING databases over 5 MB (wta_1, soccer_1, baseball_1) and filtered
to Spider hardness == `extra` (the HARDEST tier only) via the official classifier (vendored
spider_hardness.eval_hardness over each question's pre-parsed `sql`). Extra-only because a
Haiku 4.5 pilot (this suite's first seed eval) saturated the easier tiers — seed solved
≈1.00 medium / ≈0.85 hard / ≈0.65 extra — so only extra leaves the loop headroom.

Reference queries are kept only when they define one answer that is reachable from what the
solver sees: they return rows (not just NULL, 0 or 1, and no repeated rows), name their
columns, link every joined table by a condition, have no tie at a LIMIT cut-off or in a
sorted answer, do not depend on physical row order, do not sort or range-compare numbers
stored as text, do not contradict the direction the question asks for, and use only string
literals that appear in the question or schema.sql. One question is kept per distinct
(database, gold SQL), since Spider ships most queries with two paraphrases. {pool_note}
Instances recorded in skill-building/task-blocklist.json (LLM spec-audit flags, manual
autopsies — each entry carries its reason) are excluded from the pool before splitting.

Selection is deterministic: split 1:1:3 train:val:test ({counts}) BY DATABASE via
suitegen.split_grouped, so no database or gold query appears in two splits (databases that
hold an identical populated table count as one); tasks are taken in an order interleaved
across databases, so a suite spans as many schemas as the split has. "Medium" names the
suite SIZE (20/20/60), not the hardness — the content is extra-hard; val matches train in
size because it gates KEEP/REJECT every round.
Contamination note: Spider has been public since 2018 and predates every candidate
subject model's cutoff, and most of this pool comes from its training files, so absolute
scores may be memorization-inflated and this test split is NOT post-cutoff (no chronology
exists to make it so); the loop's metric is the skill-vs-baseline delta on identical tasks.
Intended worker tier: haiku — the pilot on the previous, dev-only deal measured seed solved
≈0.60-0.67; this deal has not been measured yet.

The grader (run-eval.py) opens databases/<db_id>.sqlite READ-ONLY and executes both the
gold and the predicted query.sql under a watchdog timeout + row cap: `execution_f1` =
row-multiset F1 between the two result sets (columns compared order-independently, cell
types normalised) — continuous partial credit; `solved` = 1.0 iff the predicted result
exactly matches gold (ordered when the gold query's outermost level is sorted, else as a
multiset), i.e. Spider execution accuracy. A missing, empty, non-executable, timed-out, or
over-large deliverable scores 0 on both; a missing database or broken gold query makes the
grader exit with code 3 instead (infrastructure, not a zero).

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


def connect(db_id):
    conn = sqlite3.connect(db_path(db_id))
    conn.text_factory = lambda b: b.decode("utf-8", "replace")
    return conn


def table_names(conn):
    return [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]


def _fmt_val(v):
    """One sample cell. Text is shown verbatim inside its quotes — leading and trailing
    spaces included, because a literal has to match them; a cut is marked outside the quotes."""
    if v is None:
        return "NULL"
    if not isinstance(v, str):
        return str(v).replace("\n", " ").replace("\r", " ")
    s = v.replace("\r", "\\r").replace("\n", "\\n").replace("'", "''")
    return f"'{s[:57]}'..." if len(s) > 60 else f"'{s}'"


def schema_sql(db_id):
    """CREATE TABLE DDL + up to 3 sample rows per table (as comments) — what the agent
    sees. Deterministic for the pinned db file (table scan is rowid order); schema.sql is
    hashed into the task, so any db-content drift that changes it fails the manifest."""
    conn = connect(db_id)
    cur = conn.cursor()
    tables = table_names(conn)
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


# ─── gold quality ────────────────────────────────────────────────────────────────────────────────

def mask_sql(sql):
    """sql with the CONTENTS of quoted strings blanked, same length, so structure can be
    searched without tripping over text."""
    return re.sub(r"'[^']*'|\"[^\"]*\"", lambda m: m.group()[0] + "_" * (len(m.group()) - 2) + m.group()[0], sql)


def top_level(masked):
    """masked with everything inside parentheses blanked too, same length."""
    out, depth = [], 0
    for ch in masked:
        depth -= ch == ")"
        out.append(ch if depth == 0 else " ")
        depth += ch == "("
    return "".join(out)


def is_sorted(sql):
    """Row order is part of the answer only when the OUTERMOST query has an ORDER BY."""
    return re.search(r"\border\s+by\b", top_level(mask_sql(sql)), re.I) is not None


def selects(sql):
    """The query itself, then every parenthesized sub-SELECT at any depth."""
    masked, starts = mask_sql(sql), []
    yield sql
    for i, ch in enumerate(masked):
        if ch == "(":
            starts.append(i)
        elif ch == ")":
            inner = sql[starts.pop() + 1:i]
            if re.match(r"\s*select\b", inner, re.I):
                yield inner


def order_error(run, sql, outer):
    """A tie that leaves this SELECT's ORDER BY … LIMIT result (or, for the outermost query,
    its row order) undefined; also an ordering this check cannot analyse."""
    flat = top_level(mask_sql(sql))
    m = re.search(r"\border\s+by\b", flat, re.I)
    if not m:
        return "LIMIT without ORDER BY" if re.search(r"\blimit\b", flat, re.I) else None
    lim = re.search(r"\blimit\b(.*)$", flat[m.end():], re.I | re.S)
    if lim and not re.fullmatch(r"\s*\d+\s*;?\s*", lim.group(1)):
        return "unanalysable LIMIT"
    if not lim and not outer:
        return None
    limit = int(re.search(r"\d+", lim.group(1)).group()) if lim else None
    end = m.end() + lim.start() if lim else len(sql.rstrip().rstrip(";"))
    keys, start = [], m.end()
    for c in [i for i in range(m.end(), end) if flat[i] == ","] + [end]:
        keys.append(re.sub(r"\s+(asc|desc)\s*$", "", sql[start:c].strip(), flags=re.I))
        start = c + 1
    if any(re.search(r"[<>=]", mask_sql(k)) for k in keys):
        return "ORDER BY a comparison"
    head = re.match(r"\s*select\s+(distinct\s+)?", sql, re.I)
    order = sql[m.start():end]
    plain, err1 = run(sql[:m.start()] + order)
    keyed, err2 = run(f"{head.group()}{', '.join(keys)}, {sql[head.end():m.start()]} {order}")
    n = len(keys)
    if err1 or err2 or collections.Counter(plain) != collections.Counter(r[n:] for r in keyed):
        return "unanalysable ORDER BY"
    if limit is not None and len(keyed) > limit and keyed[limit - 1][:n] == keyed[limit][:n]:
        return "tie at the LIMIT cut-off"
    top = keyed[:limit]
    if limit is not None and any(None in r[:n] for r in top):
        return "NULL sort key inside the LIMIT"
    if outer and any(a[:n] == b[:n] and sorted(map(repr, a)) != sorted(map(repr, b)) for a, b in zip(top, top[1:])):
        return "ties leave the row order open"
    return None


def is_cartesian(sql):
    """A join whose tables are not all connected by `a.x = b.y` conditions (a missing ON, or
    a column equated with itself) — the reference then pairs unrelated rows."""
    for s in selects(sql):
        for part in re.split(r"\b(?:union|intersect|except)\b", top_level(mask_sql(s)).lower()):
            source = re.search(r"\bfrom\b.*?(?=\bwhere\b|\bgroup\b|\border\b|\blimit\b|$)", part, re.S)
            names = [alias or table for table, alias in re.findall(
                r"(?:\bfrom|\bjoin|,)\s+(\w+)(?:\s+as\s+(\w+))?", source.group() if source else "")]
            joined, links = set(names[:1]), re.findall(r"(\w+)\s*\.\s*\w+\s*=\s*(\w+)\s*\.\s*\w+", part)
            for _ in names:
                joined |= {x for link in links if joined & set(link) for x in link}
            if set(names) - joined:
                return True
    return False


NUMERIC_TEXT = re.compile(r"\s*[-+$]?\d[\d,]*(\.\d+)?\s*%?\s*|\s*\d{1,2}/\d{1,2}/\d{2,4}\b.*")


def text_number_columns(conn):
    """{(table, column)} (lower-case) whose TEXT values are mostly numbers or m/d/y dates and
    do not all have one width — text order is then not the order the value means."""
    out = set()
    for t in table_names(conn):
        for c in [r[1] for r in conn.execute(f'PRAGMA table_info("{t}")')]:
            vals = [r[0] for r in conn.execute(f'SELECT DISTINCT "{c}" FROM "{t}" WHERE typeof("{c}") = \'text\' LIMIT 5000')]
            numeric = [v for v in vals if NUMERIC_TEXT.fullmatch(v)]
            slashed = any("/" in v for v in numeric)
            if len(numeric) * 2 > len(vals) and (slashed or len({len(v.strip()) for v in numeric}) > 1):
                out.add((t.lower(), c.lower()))
    return out


def compares_text_numbers(sql, columns):
    """Does the query sort, MIN/MAX or range-compare one of those columns?"""
    masked = mask_sql(sql).lower()
    used = set(re.findall(r"\w+", masked))
    names = {c for t, c in columns if t in used and c in used}
    col = r"(?:\w+\s*\.\s*)?(\w+)"
    hits = re.findall(rf"\b(?:min|max)\s*\(\s*{col}\s*\)", masked)
    hits += re.findall(rf"{col}\s*(?:<|>|(?:not\s+)?between\b)", masked) + re.findall(rf"[<>]=?\s*{col}", masked)
    for m in re.finditer(r"\border\s+by\b", masked):
        hits += re.findall(r"\w+", re.split(r"\blimit\b|\bunion\b|\bintersect\b|\bexcept\b", masked[m.end():])[0])
    return bool(names & set(hits))


LOW = r"fewest|least|lowest|smallest|minimum|cheapest|shortest|minimal"
HIGH = r"most|highest|largest|greatest|maximum|biggest|longest|maximal"
ORDER_CUE = r"\border|\bsort|ascend|descend|alphabet|increasing|decreasing|\brank|lexicograph|chronolog|\bfrom\b.*\bto\b"


def question_error(question, sql):
    """The question asks for one end of a ranking and the gold takes the other, or the gold
    demands a row order the question never mentions."""
    q = re.sub(r"\bat (least|most)\b", " ", question.lower())
    flat = top_level(mask_sql(sql)).lower()
    m = re.search(r"\border\s+by\b(.*?)(\blimit\b.*)?$", flat, re.S)
    if not m:
        return None
    if not m.group(2):
        return None if re.search(ORDER_CUE, q) else "sorted gold, but the question asks for no order"
    low, high = (re.search(rf"\b({words})\b", q) for words in (LOW, HIGH))
    down = "desc" in m.group(1)
    if (low and not high and down) or (high and not low and not down):
        return "sort direction contradicts the question"
    return None


def literal_error(question, schema, sql):
    """A string literal the solver has no way to spell: not in the question, not in schema.sql."""
    seen = question + "\n" + schema
    for lit in re.findall(r"'([^']*)'|\"([^\"]*)\"", sql):
        for part in re.split(r"[%_]", lit[0] or lit[1]):
            if part.strip() and part not in seen:
                return "literal not shown to the solver"
    return None


class GoldChecker:
    """gold_error over a pool; per-database work is done once."""

    def __init__(self, grader):
        self.grader, self.dbs = grader, {}

    def _db(self, db_id):
        if db_id not in self.dbs:
            conn, rev = connect(db_id), sqlite3.connect(":memory:")
            rev.text_factory = conn.text_factory
            rev.execute("ATTACH ? AS src", (db_path(db_id),))
            for t in table_names(conn):  # same rows, stored in the opposite order
                rev.execute(f'CREATE TABLE main."{t}" AS SELECT * FROM src."{t}" ORDER BY rowid DESC')
            rev.commit()
            rev.execute("DETACH src")
            self.dbs[db_id] = (conn, rev, text_number_columns(conn), schema_sql(db_id))
        return self.dbs[db_id]

    def error(self, r):
        conn, rev, text_numbers, schema = self._db(r["db_id"])
        sql, run = r["query"], lambda s: self.grader.run_query(conn, s, 5)
        rows, err = run(sql)
        if err:
            return "gold does not execute"
        if not rows:
            return "gold returns no rows"
        if all(v in (None, 0, 1) for row in rows for v in row):
            return "gold is only NULL, 0 or 1"
        if self.grader.compare(rows, list(dict.fromkeys(rows)), False)[1] != 1.0:
            return "gold repeats rows (DISTINCT or not is a guess)"
        if re.match(r"\s*select\s+(distinct\s+)?\*", sql, re.I):
            return "gold is SELECT *"
        if is_cartesian(sql):
            return "gold joins unrelated rows"
        for i, s in enumerate(selects(sql)):
            why = order_error(run, s, outer=i == 0)
            if why:
                return why
        flipped, err = self.grader.run_query(rev, sql, 5)
        if err or self.grader.compare(rows, flipped, is_sorted(sql))[1] != 1.0:
            return "answer depends on physical row order"
        if compares_text_numbers(sql, text_numbers):
            return "orders or compares numbers stored as text"
        return question_error(r["question"], sql) or literal_error(r["question"], schema, sql)


def gold_key(r):
    """Paraphrase family: same database, same gold SQL up to whitespace and case."""
    return re.sub(r"\s+", " ", r["query"]).strip().rstrip("; ").lower()


def filter_gold(pool, grader):
    """Drop unsound gold (counted, not recorded — recomputable from the raw data), then keep
    one question per (database, gold SQL): the first by stable id."""
    checker, dropped, kept = GoldChecker(grader), collections.Counter(), {}
    for r in pool:
        why = checker.error(r)
        if why:
            dropped[why] += 1
        elif kept.setdefault((r["db_id"], gold_key(r)), r) is not r:
            dropped["paraphrase of a kept question"] += 1
    print(f"gold filter: {len(kept)} kept of {len(pool)}")
    for why, n in dropped.most_common():
        print(f"  dropped {n:4d}  {why}")
    return list(kept.values())


def database_groups(pool):
    """{db_id: group}. Databases sharing a gold query or an identical populated table are one
    group (ten Spider databases embed the same Student table)."""
    root = {}

    def find(k):
        while root.setdefault(k, k) != k:
            k = root[k]
        return k

    def join(a, b):
        a, b = sorted([find(a), find(b)])
        root[b] = a

    owner = {}
    for r in pool:
        join(r["db_id"], owner.setdefault(gold_key(r), r["db_id"]))
    for db_id in sorted({r["db_id"] for r in pool}):
        conn = connect(db_id)
        for t in table_names(conn):
            cols = tuple(c[1].lower() for c in conn.execute(f'PRAGMA table_info("{t}")'))
            rows = conn.execute(f'SELECT * FROM "{t}" LIMIT 50').fetchall()
            if len(rows) >= 5:
                join(db_id, owner.setdefault((cols, repr(rows)), db_id))
        conn.close()
    return {r["db_id"]: find(r["db_id"]) for r in pool}


def task_files(r):
    model_files = {
        "question.txt": r["question"].strip() + "\n",
        "schema.sql": schema_sql(r["db_id"]),
    }
    grader_files = {"gold.json": {
        "db_id": r["db_id"],
        "gold_sql": r["query"],
        "order_matters": is_sorted(r["query"]),
    }}
    return model_files, grader_files


def load_pool():
    pool, seen = [], set()
    for source in SOURCES:
        with open(os.path.join(DATA, source), encoding="utf-8") as f:
            rows = json.load(f)
        for r in rows:
            if os.path.getsize(db_path(r["db_id"])) > MAX_DB_BYTES:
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
          f"(hardness {sorted(KEEP_HARDNESS)} only, databases over {MAX_DB_BYTES} bytes excluded)")
    pool.sort(key=lambda r: r["id"])
    return pool


def verify_pool(pool, grader, skill_dir):
    """Gold must execute and score solved=1.0 against the shipped db. Drop anything else
    and record it in the task blocklist so future builds exclude it up front."""
    kept, dropped = [], []
    for r in pool:
        f1, solved, summ = grader.grade(db_path(r["db_id"]), r["query"], r["query"], is_sorted(r["query"]))
        if (f1, solved) != (1.0, 1.0):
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
    """The SELECTION: blocklist-filter, gold-filter, split by database, tier. Runs only on
    --redeal or a first build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["id"], suitegen.load_blocklist(skill_dir))
    pool = verify_pool(filter_gold(pool, grader), grader, skill_dir)
    group = database_groups(pool)
    windows = dict(zip(["train", "val", "test"], suitegen.split_grouped(
        pool, id_of=lambda r: r["id"], group_of=lambda r: group[r["db_id"]], ratio=RATIO)))
    plan = {}
    for split, items in windows.items():
        plan[f"spider-{split}-medium"] = items[:MEDIUM[split]]
        print(f"  {split}: {len({group[r['db_id']] for r in items})} database groups, {len(items)} questions")
    suitegen.assert_disjoint(windows.values(), lambda r: r["db_id"], "database")
    suitegen.assert_disjoint(windows.values(), gold_key, "gold query")
    return plan, {"pool": len(pool), "databases": len(group), "groups": len(set(group.values()))}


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
        plan, extra = compute_plan(grader, skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan, extra = plan_from_manifest(manifest["suites"]), manifest["extra"]

    counts = ", ".join(f"{s}={len(plan[f'spider-{s}-medium'])}" for s in ["train", "val", "test"])
    pool_note = (f"{extra['pool']} questions over {extra['databases']} databases "
                 f"({extra['groups']} groups) survive.")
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
            f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(), counts=counts,
                                    pool_note=pool_note))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "spider", record, extra=extra)


if __name__ == "__main__":
    main()
