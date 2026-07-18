#!/usr/bin/env python3
# RETIRED 2026-07-17 (user decision, BIRD precedent): the LLM spec audit
# (audit-tasks.mjs, sonnet) flagged 63 of the 100 dealt table-tasks — questions requiring
# world knowledge the table lacks (nationality, country-of-club), ambiguous phrasings
# graded against one annotator's reading, and gold answers contradicting the table
# itself. Per-table exclusion can't fix a question-level defect rate this high without
# either discarding mostly-good tables or question-level salvage tooling that wasn't
# judged worth the slot. The suites are removed from config.json; the 63 audit verdicts
# (with evidence) are preserved in skill-building/task-blocklist.json. The builder below
# still works if the benchmark is ever revisited with question-level filtering.
#
# Build the wtq-{train,val,test}-{small,medium} suites from WikiTableQuestions.
#
#   python build-suites.py            # expects data/WikiTableQuestions/ (see below)
#
# Data: official release 1.0.2 "compact" zip, downloaded 2026-07-12 from
#   https://github.com/ppasupat/WikiTableQuestions/releases/download/v1.0.2/WikiTableQuestions-1.0.2-compact.zip
# (Pasupat & Liang, ACL 2015; data license CC BY-SA 4.0). We read the CoreNLP-tagged
# question files tagged/data/{training,pristine-seen-tables,pristine-unseen-tables}.tagged
# — the same files the official evaluator.py reads — because they carry targetCanon, the
# canonical value needed for numeric/date matching. Tables come from csv/<dir>-csv/<n>.csv.
#
# Task shape: ONE instance = ONE table + K=8 questions about it, bundled to amortize the
# per-session cost; deliverable is answers.json (question id -> answer). The grader
# (skill-building/run-eval.py, a Python 3 port of the official evaluator's matching) scores
# each question independently -> question_accuracy is the continuous gradient, solved is
# all-or-nothing.
#
# Uniform subset (one grader must score every instance identically):
#   - single-answer questions only (no "|" in raw targetValue; multi-answer denotations
#     would need set comparison the JSON deliverable can't express unambiguously)
#   - duplicate question texts within a table dropped (annotation noise; keep lowest id)
#   - tables <= 20 KB whose csv exists (median table is 1.3 KB; cap bounds context size)
#   - tables with >= K eligible questions
# Pool after filtering: ~1,681 of 2,108 tables — far more than the 100 the medium tier needs.
#
# Sizes: the user asked for the small AND medium tiers instead of lite/full —
# medium (20/20/60, the reporting suite) and small (10/10/30, the iteration suite), both
# honoring the 1:1:3 train:val:test ratio (val matches train in size because it gates
# KEEP/REJECT every round), with small a NESTED subset of medium
# (pick_evenly over medium's chosen tables) so small scores predict medium.
#
# Determinism: the stable id is the table's csv path; suitegen.split_hashed_trainval over
# it (no RNG, no timestamps) cuts the TEST window exactly as split_hashed would — a sha256
# shuffle of the path at 1:1:3, so test membership never moves when train/val are re-cut —
# and deals the train+val remainder round-robin 1:1 in (table byte size, salted sha256)
# order: train and val carry matched table-size profiles and otherwise differ by a fresh
# hash draw independent of the first shuffle (one hash order cut into contiguous windows
# is a single draw, and the 2026-07-12 draw landed train and val at visibly different
# difficulty). Table size is the only difficulty covariate available at build time.
# pick_evenly selects tables inside each split (size-spread for train/val). Questions
# within a table sort by (id prefix, id number) and pick_evenly chooses K. Splits are
# disjoint BY TABLE, so no table (and hence no answer) leaks across splits. All instances
# predate every model cutoff (dataset published 2015, answers public on GitHub) —
# contamination resistance is weak and cannot be improved, so a chronological test split
# would buy nothing anyway.

import csv
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

WTQ = os.path.join(HERE, "data", "WikiTableQuestions")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER = os.path.join(HERE, "run-eval.py")

TAGGED = ["training.tagged", "pristine-seen-tables.tagged", "pristine-unseen-tables.tagged"]
K = 8                      # questions bundled per task
MAX_TABLE_BYTES = 20_000

TIERS = {
    "small":  {"train": 10, "val": 10, "test": 30},
    "medium": {"train": 20, "val": 20, "test": 60},
}

# eval/ is fully gitignored, so this script must regenerate EVERYTHING in a suite dir —
# fixtures, tasks.jsonl, grader, and the suite.md prose below (lesson of the LCB rebuild,
# where hand-written suite.md files were lost with the deleted eval dirs).
SUITE_MD = """---
name: {name}
split: "{split}"
runner: ["python", "run-eval.py"]
---

# {name} — WikiTableQuestions, {n} tables x 8 questions each ({SPLIT} split, {SIZE} tier)

Source: WikiTableQuestions v1.0.2 (Pasupat & Liang, ACL 2015), official GitHub release
compact zip downloaded 2026-07-12 (data license CC BY-SA 4.0). One task = one Wikipedia
table plus 8 single-answer questions about it, bundled to amortize per-session cost. The
agent delivers answers.json; the grader (a Python 3 port of the official evaluator.py
matching: normalized-string identity, numeric equality, date equality, using the CoreNLP
targetCanon values) scores each question independently. Tests: `question_accuracy` =
fraction of the 8 questions correct (the continuous gradient); `solved` = all 8 correct
(all-or-nothing).

Selection is deterministic (skill-building/build-suites.py): single-answer questions only,
duplicate question texts dropped, tables <= 20 KB with >= 8 eligible questions (pool 1,681
of 2,108 tables), split 1:1:3 into disjoint-BY-TABLE train/val/test splits via
suitegen.split_hashed_trainval: the test window is a sha256 shuffle of the table path (cut
exactly as split_hashed cuts it, so test membership is fixed independent of the train/val
boundary), and the train+val remainder is dealt round-robin 1:1 in (table byte size,
salted sha256) order — train and val carry matched table-size profiles (the only
build-time difficulty covariate) and otherwise differ by a fresh hash draw. pick_evenly
within each split. The dataset predates
every model cutoff (public since 2015, answers on GitHub), so contamination resistance is
weak regardless of split scheme —
mitigated only by the questions being computation-shaped rather than knowledge-shaped.

Sizes: this benchmark ships at the small (10/10/30) and medium (20/20/60) tiers instead of
lite/full — small is the iteration tier and NESTS inside medium (same splits, fewer
tables) so small scores predict medium. Intended worker tier: haiku (floor unmeasured —
pilot a few cells before committing to a long run).

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""

PROMPT = (
    "Task {tid}: table.csv holds one data table; questions.md lists {k} questions "
    "(q1-q{k}), each answerable from the table alone. Answer all of them and write "
    'output/answers.json: a single JSON object mapping every question id to its answer '
    'as a JSON string, e.g. {{"q1": "2004", "q2": "Bangkok, Thailand"}}. When the answer '
    "is a value from the table, copy the cell text verbatim; for computed numbers write "
    "plain digits without thousands separators or units; for full dates use yyyy-mm-dd. "
    "Each question is graded independently by exact match after normalization (case, "
    "whitespace, punctuation, numeric and date equivalence) — there is no partial credit "
    "within a question, and a missing question scores zero, so answer every one."
)


def tsv_unescape(x):
    """Official TSV escaping: \\n -> newline, \\p -> pipe, \\\\ -> backslash."""
    return x.replace(r"\n", "\n").replace(r"\p", "|").replace("\\\\", "\\")


def table_key(context):
    m = re.fullmatch(r"csv/(\d+)-csv/(\d+)\.csv", context)
    assert m, f"unexpected context path: {context}"
    return (int(m.group(1)), int(m.group(2)))


def question_key(qid):
    m = re.fullmatch(r"([a-z]+)-(\d+)", qid)
    assert m, f"unexpected question id: {qid}"
    return (m.group(1), int(m.group(2)))


def load_pool():
    """-> sorted list of (context, [question rows]) passing the uniform-subset filters."""
    by_table = {}
    total = 0
    for fn in TAGGED:
        with open(os.path.join(WTQ, "tagged", "data", fn), encoding="utf-8") as f:
            for row in csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
                total += 1
                if "|" in row["targetValue"]:  # multi-answer denotation
                    continue
                by_table.setdefault(row["context"], []).append(row)

    pool = []
    for context in sorted(by_table, key=table_key):
        path = os.path.join(WTQ, context)
        if not os.path.exists(path) or os.path.getsize(path) > MAX_TABLE_BYTES:
            continue
        seen, rows = set(), []
        for row in sorted(by_table[context], key=lambda r: question_key(r["id"])):
            text = " ".join(row["utterance"].split()).lower()
            if text in seen:  # duplicate annotation of the same question
                continue
            seen.add(text)
            rows.append(row)
        if len(rows) >= K:
            pool.append((context, rows))
    print(f"pool: {len(pool)} tables (of {len(by_table)}) from {total} questions")
    return pool


def table_files(context, rows, qids=None):
    """One task's files. qids (from the manifest) locks the exact question picks; without
    it, pick_evenly chooses — the computed picks are what the manifest then records."""
    if qids is None:
        chosen = suitegen.pick_evenly(rows, K)
    else:
        by_qid = {row["id"]: row for row in rows}
        missing = [q for q in qids if q not in by_qid]
        if missing:
            sys.exit(f"{context}: manifest question ids {missing} not in raw data — "
                     f"re-fetch the recorded release, or --redeal deliberately")
        chosen = [by_qid[q] for q in qids]
    with open(os.path.join(WTQ, context), encoding="utf-8") as f:
        table_csv = f.read()
    questions_md = "# Questions\n\n" + "".join(
        f"- q{j}: {tsv_unescape(row['utterance']).strip()}\n"
        for j, row in enumerate(chosen, 1))
    expected = {}
    for j, row in enumerate(chosen, 1):
        target = [tsv_unescape(row["targetValue"])]
        canon = [tsv_unescape(row["targetCanon"])] if row["targetCanon"] else [None]
        expected[f"q{j}"] = {"target": target, "canon": canon}
    model_files = {"table.csv": table_csv, "questions.md": questions_md}
    grader_files = {"expected.json": {"questions": expected}}
    return model_files, grader_files, chosen


def compute_plan(skill_dir, pool):
    """The SELECTION: blocklist-filter, split, tier. Runs only on --redeal or a first
    build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(pool, lambda t: t[0], suitegen.load_blocklist(skill_dir))
    need = sum(TIERS["medium"].values())
    assert len(pool) >= need, f"pool {len(pool)} < medium tier total {need}"
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda t: t[0],
        key=lambda t: os.path.getsize(os.path.join(WTQ, t[0])))))
    plan = {}
    for split in ["train", "val", "test"]:
        medium = suitegen.pick_evenly(windows[split], TIERS["medium"][split])
        plan[f"wtq-{split}-medium"] = [(c, rows, None) for c, rows in medium]
        plan[f"wtq-{split}-small"] = [(c, rows, None) for c, rows in
                                      suitegen.pick_evenly(medium, TIERS["small"][split])]
    return plan


def plan_from_manifest(doc, pool):
    """Rebuild exactly the recorded selection, including per-table question picks."""
    by_table = {c: rows for c, rows in pool}
    plan = {}
    for suite, entries in doc["suites"].items():
        missing = [e["id"] for e in entries if e["id"] not in by_table]
        if missing:
            sys.exit(f"{suite}: manifest tables {missing} not in raw data — re-fetch the "
                     f"recorded release, or --redeal deliberately")
        plan[suite] = [(e["id"], by_table[e["id"]], e["questions"]) for e in entries]
    return plan


def main():
    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    redeal = "--redeal" in sys.argv[1:]
    manifest = None if redeal else suitegen.load_manifest(skill_dir)
    pool = load_pool()
    if manifest is None:
        plan = compute_plan(skill_dir, pool)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan = plan_from_manifest(manifest, pool)

    record = {}
    for split in ["train", "val", "test"]:
        for size in ["medium", "small"]:
            suite = f"wtq-{split}-{size}"
            w = suitegen.SuiteWriter(os.path.join(EVAL, suite))
            record[suite] = []
            for i, (context, rows, qids) in enumerate(plan[suite], 1):
                model_files, grader_files, chosen = table_files(context, rows, qids)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": context, "sha": sha,
                                      "questions": [row["id"] for row in chosen]})
                w.add_task(
                    f"t{i}", PROMPT.format(tid=f"t{i}", k=K),
                    model_files=model_files,
                    grader_files=grader_files,
                    required=["answers.json"],
                    meta={
                        "table": context,
                        "source_ids": [row["id"] for row in chosen],
                        "eligible_questions": len(rows),
                    },
                )
            w.finish()
            shutil.copyfile(GRADER, os.path.join(EVAL, suite, "run-eval.py"))
            md = SUITE_MD.format(name=suite, split=split, n=len(plan[suite]),
                                 SPLIT=split.upper(), SIZE=size.upper())
            with open(os.path.join(EVAL, suite, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(md)
            print(f"{suite}: grader + suite.md written")
    if manifest is None:
        suitegen.write_manifest(skill_dir, "wikitablequestions", record)


if __name__ == "__main__":
    main()
