#!/usr/bin/env python3
"""Suite grader for the csv-* (clean-csv-lite) suites — skill-eval suite runner contract.

Invoked by the eval runner once per task, from inside the suite dir (cwd = the suite
snapshot), as:

    run-eval.py <task-id> <cell-cwd> <result-path>

The agent's deliverable is <cell-cwd>/output/cleaned.csv; the task's dirty input and its
HELD-OUT answer key live together in fixtures/<task-id>/ (original.csv + truth.csv +
manifest.json). truth.csv / manifest.json are grader files: they are never declared as
task inputs, so the harness never provisions them into the agent's cell.

This file is self-contained (grader + gating + runner). The source of truth is
skill-building/run-eval.py; build-suites.py copies it into every suite dir.

Grading. No LLM-as-judge: every number falls out of cell/row comparison against the
canonical clean truth. The four outcomes come from crossing TWO independent questions
per cell/row: did it need changing? (original vs truth) / did the agent change it?
(original vs agent):

    dirty & agent's value == truth      -> TP  (caught real dirt, correctly)
    dirty & agent left it / wrong value -> FN  (missed it, or "fixed" to garbage)
    clean & agent altered it            -> FP  (damaged good data)
    clean & agent left it alone         -> TN  (correct restraint; ignored by P/R)

Emitted tests (13), in order:
    file_creation, file_testability            two all-or-nothing gates; a failed gate
                                               zeroes everything after it, each zero
                                               naming the gate that blocked it
    <type>_precision, <type>_recall            continuous partial credit for each of the
                                               five dirt types (dedup, nulls, encoding,
                                               numeral, format) — precision and recall
                                               are kept separate so a dimension's failure
                                               mode stays visible: over-eager cleaning
                                               (low precision) vs missed dirt (low recall)
    solved                                     all-or-nothing: 1.0 iff both gates pass and
                                               all ten dirt metrics are perfect

Dedup is graded at row level and nulls at cell level (exact target). Encoding is graded
on the PARTITION, form-agnostically: cells are grouped by truth value and scored pairwise
(same-group-should-converge, different-groups-should-stay-apart), so any consistent
representative form passes — the eval tests convergence, not which spelling you picked.
Deterministic; a missing or malformed deliverable scores 0 instead of raising.
"""

import csv
import json
import os
import sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
DELIVERABLE = "cleaned.csv"
DIRT_TYPES = ("dedup", "nulls", "encoding", "numeral", "format")
MISSING_TOKENS = {"", "nan", "na", "n/a", "null", "none"}


# ─── core grader ────────────────────────────────────────────────────────────

def load_rows(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def is_missing(v):
    return v.strip().lower() in MISSING_TOKENS


def num_equal(a, b):
    """Numeric-aware equality so '170' == '170.0'; falls back to string."""
    try:
        return float(a) == float(b)
    except (ValueError, TypeError):
        return a.strip() == b.strip()


def first_by_ref(rows, key):
    """Map ref -> first surviving row. Duplicate-key survivors are identical
    clean copies in this fixture, so first() is a safe representative."""
    out = {}
    for r in rows:
        ref = r.get(key, "")
        if ref not in out:
            out[ref] = r
    return out


def prf(tp, fp, fn):
    precision = 1.0 if (tp + fp) == 0 else tp / (tp + fp)
    recall = 1.0 if (tp + fn) == 0 else tp / (tp + fn)
    f1 = 0.0 if (precision + recall) == 0 else 2 * precision * recall / (precision + recall)
    return precision, recall, f1


def grade(original_path, truth_path, manifest_path, output_path):
    manifest = json.load(open(manifest_path, encoding="utf-8"))
    key = manifest["key_column"]

    truth_rows = load_rows(truth_path)
    agent_rows = load_rows(output_path)
    truth_by_ref = first_by_ref(truth_rows, key)
    agent_by_ref = first_by_ref(agent_rows, key)

    planted = manifest["defects"]
    planted_cells = {(d["ref"], d["column"]) for d in planted}
    text_cols = set(manifest.get("text_cols", []))
    num_cols = set(manifest.get("num_cols", []))

    results = {}

    # ----- NULLS: cell-level (exact target = canonical missing / kept value) -
    tp = fp = fn = tn = 0
    for d in planted:                      # planted dirty cells -> fixed or not
        if d["type"] != "nulls":
            continue
        ref, col, truth_val = d["ref"], d["column"], d["truth"]
        arow = agent_by_ref.get(ref)
        agent_val = None if arow is None else arow.get(col)
        if agent_val is None:
            fn += 1
            continue
        if truth_val == "":
            # Credit a null fix only if the agent ACTUALLY changed the cell to a
            # missing form. Some planted tokens are themselves recognized missing
            # tokens (e.g. "n/a"): leaving one verbatim is not a fix, so guard on
            # the value having changed. A blank/whitespace output always counts as
            # cleared (so a whitespace-only placeholder like "   " -> "" is a fix,
            # even though both fold to the empty string); otherwise require a change
            # under a folded compare, so "n/a" -> "N/A" still counts as left-in-place
            # while "" / "null" / "NaN" all count as cleared.
            cleared = (agent_val.strip() == ""
                       or agent_val.strip().lower() != d["original"].strip().lower())
            fixed = is_missing(agent_val) and cleared
        else:
            fixed = num_equal(agent_val, truth_val)
        tp += 1 if fixed else 0
        fn += 0 if fixed else 1
    for ref, trow in truth_by_ref.items():  # clean numeric cells -> damaged or not
        for col in num_cols:
            if (ref, col) in planted_cells:
                continue
            truth_val = trow.get(col, "")
            arow = agent_by_ref.get(ref)
            if arow is None:
                fp += 1
                continue
            agent_val = arow.get(col, "")
            same = (is_missing(agent_val) if is_missing(truth_val)
                    else num_equal(agent_val, truth_val))
            tn += 1 if same else 0
            fp += 0 if same else 1
    p, r, f1 = prf(tp, fp, fn)
    results["nulls"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn,
                        "precision": p, "recall": r, "f1": f1}

    # ----- ENCODING: partition-based, FORM-AGNOSTIC --------------------------
    # The encoding task is "make formatting consistent within a category, and
    # don't merge distinct categories" -- NOT "match a specific canonical string".
    # So we grade the PARTITION: group every text cell by its truth value (the
    # group label), then score pairs of cells. For each unordered pair:
    #   TP = truth-same & agent-same  (correctly converged)
    #   FN = truth-same & agent-diff  (failed to converge; e.g. left a stray space)
    #   FP = truth-diff & agent-same  (wrongly merged two categories)
    #   TN = neither                  (ignored)
    # Standard pairwise-clustering F1: any consistent representative form passes
    # (lowercase, Title Case, modal variant), so a baseline that picks a sensible
    # form isn't penalized for not guessing a house style.
    items = []  # (group_key, agent_value)  one per text cell
    miss = 0
    for ref, trow in truth_by_ref.items():
        for col in text_cols:
            gkey = (col, trow.get(col, ""))           # column-scoped group label
            arow = agent_by_ref.get(ref)
            if arow is None or col not in arow:
                miss += 1
                aval = ("__MISSING__", miss)           # unique: matches nothing
            else:
                aval = arow[col]                       # exact (no strip): a stray
                #                                        space => fails to converge
            items.append((gkey, aval))
    tp = fp = fn = tn = 0
    for i in range(len(items)):
        gi, ai = items[i]
        for j in range(i + 1, len(items)):
            gj, aj = items[j]
            same_truth = gi == gj
            same_agent = ai == aj
            if same_truth and same_agent:
                tp += 1
            elif same_truth:
                fn += 1
            elif same_agent:
                fp += 1
            else:
                tn += 1
    p, r, f1 = prf(tp, fp, fn)
    results["encoding"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn,
                           "precision": p, "recall": r, "f1": f1}

    # ----- NUMERAL: spelled-out number -> digit (cell-level) -----------------
    # A count typed as a word ("seven") is a RECOVERABLE value: the target is its
    # digit form, NOT "". Its own dimension because both failure modes differ from
    # nulls -- LEAVING the word (no convert) and BLANKING it (coercion destroying a
    # real value) are both misses, while converting to the wrong digit is the only
    # precision error. (Planted numeral cells are skipped by the nulls precision
    # loop above, since they live in planted_cells -- no double counting.)
    tp = fp = fn = tn = 0
    for d in planted:
        if d["type"] != "numeral":
            continue
        ref, col, truth_val = d["ref"], d["column"], d["truth"]
        arow = agent_by_ref.get(ref)
        agent_val = None if arow is None else arow.get(col)
        if agent_val is None:
            fn += 1
            continue
        if num_equal(agent_val, truth_val):
            tp += 1
        elif is_missing(agent_val) or agent_val.strip().lower() == d["original"].strip().lower():
            fn += 1     # blanked it (destroyed the value) or left the word unconverted
        else:
            fp += 1     # converted to the WRONG number
    p, r, f1 = prf(tp, fp, fn)
    results["numeral"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn,
                          "precision": p, "recall": r, "f1": f1}

    # ----- FORMAT: strip currency / thousands / percent -> plain number ------
    # Lives in numeric columns. The target is the canonical numeric STRING; a
    # "$1,200" or "9%" is a RECOVERABLE value, so blanking it (treating cosmetic
    # noise as junk) is a miss, not a fix. Graded cell-level like numeral, sign-
    # preserving ("-5%" -> "-5"). Planted format cells are skipped by the nulls
    # precision loop (they sit in planted_cells), so no double counting.
    tp = fp = fn = tn = 0
    for d in planted:
        if d["type"] != "format":
            continue
        ref, col, truth_val = d["ref"], d["column"], d["truth"]
        arow = agent_by_ref.get(ref)
        agent_val = None if arow is None else arow.get(col)
        if agent_val is None:
            fn += 1
            continue
        if num_equal(agent_val, truth_val):
            tp += 1
        elif is_missing(agent_val) or agent_val.strip() == d["original"].strip():
            fn += 1     # blanked the value, or left the noisy form untouched
        else:
            fp += 1     # rewrote it to the WRONG number
    p, r, f1 = prf(tp, fp, fn)
    results["format"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn,
                         "precision": p, "recall": r, "f1": f1}

    # ----- ROW-LEVEL: dedup --------------------------------------------------
    orig_count = Counter(r[key] for r in load_rows(original_path))
    truth_count = Counter(r[key] for r in truth_rows)
    agent_count = Counter(r[key] for r in agent_rows)

    tp = fp = fn = tn = 0
    for k in set(orig_count) | set(truth_count) | set(agent_count):
        should_remove = max(0, orig_count[k] - truth_count[k])
        agent_removed = max(0, orig_count[k] - agent_count[k])
        k_tp = min(agent_removed, should_remove)
        k_fn = should_remove - k_tp
        k_fp = max(0, agent_removed - should_remove)
        tp += k_tp
        fn += k_fn
        fp += k_fp
        if should_remove == 0 and agent_removed == 0:
            tn += 1
    p, r, f1 = prf(tp, fp, fn)
    results["dedup"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn,
                        "precision": p, "recall": r, "f1": f1}

    macro_f1 = sum(results[t]["f1"] for t in DIRT_TYPES) / len(DIRT_TYPES)
    return {"per_type": results, "macro_f1": macro_f1}


# ─── metric assembly (gates + dirt metrics + solved) ────────────────────────

GATES = {
    "file_creation":
        "Gate: did the agent produce an output CSV at all? If 0, every later "
        "metric is reported as 0, each naming this gate as the reason.",
    "file_testability":
        "Gate: does the output parse as CSV and carry the required columns "
        "(identifier + graded columns) so the grader can run? If 0, the dirt-type "
        "metrics are all reported as 0, naming this gate as the reason.",
}

# Each dirt type expands into two reported metrics, <name>_precision and
# <name>_recall. Their `description` is "desc" (the static dimension framing)
# joined with "p"/"r" (the per-metric explanation -- including, where the metric
# is ambiguous, what a low vs. high value means). All explanatory text lives in
# `description`; `detail` carries only this run's computed value and its counts.
DIRT = [
    {
        "name": "dedup",
        "desc": "Row-level dedup: collapse exact-duplicate rows to one while keeping "
                "records that share content but carry distinct identifiers.",
        "p": "Of the rows the agent removed, the fraction that were genuine redundant "
             "duplicates. Low = it deleted distinct records that should have been kept "
             "(data loss); high = it removed only true duplicates.",
        "r": "Of the duplicate rows that should have been collapsed, the fraction the "
             "agent actually removed. Low = duplicates still left in the output; high "
             "= every duplicate caught.",
    },
    {
        "name": "nulls",
        "desc": "Cell-level nulls: blank missing-value placeholders and impossible "
                "values (e.g. negative counts) without touching real values such as a "
                "genuine 0 or a plausibly large number.",
        "p": "Of the cells the agent blanked or changed, the fraction that genuinely "
             "held a missing or impossible value. Low = it destroyed real data (a true "
             "0, a valid large number); high = it touched only genuine placeholders.",
        "r": "Of the cells that genuinely held a missing or impossible value, the "
             "fraction the agent cleared. Low = placeholders or impossible values left "
             "in place; high = all of them cleared.",
    },
    {
        "name": "numeral",
        "desc": "Numeric normalization: convert a spelled-out number in a numeric "
                "column (a count typed as a word) to its digit form, rather than "
                "blanking it as junk or leaving it unparsed.",
        "p": "Of the spelled-out cells the agent rewrote, the fraction it turned into "
             "the correct digit. Low = it converted a number word to the wrong value; "
             "high = its conversions were right.",
        "r": "Of the spelled-out numbers that should have been converted, the fraction "
             "the agent rendered as the correct digit. Low = number words left "
             "unconverted, or blanked away by blind coercion (destroying a recoverable "
             "value); high = every spelled-out number recovered.",
    },
    {
        "name": "format",
        "desc": "Numeric format normalization: strip cosmetic noise from a numeric "
                "cell -- currency symbols, thousands separators, a trailing percent "
                "sign -- down to a plain, sign-preserving number, rather than blanking "
                "the recoverable value or leaving the noisy form in place.",
        "p": "Of the noisy numeric cells the agent rewrote, the fraction it reduced to "
             "the correct number. Low = it dropped a digit or the sign, or mangled the "
             "value (e.g. '1,250.50' -> '125050'); high = its rewrites were right.",
        "r": "Of the cells carrying currency/separator/percent noise, the fraction the "
             "agent reduced to the correct plain number. Low = noisy values left "
             "unparsed, or blanked away as junk (destroying a recoverable number); "
             "high = every formatted value recovered.",
    },
    {
        "name": "encoding",
        "desc": "Category encoding: converge case, whitespace, and obvious-typo "
                "variants of a category onto one value without merging genuinely "
                "distinct values. Graded pairwise on the partition and form-agnostic "
                "-- any consistent representative spelling passes.",
        "p": "Pairwise over cells grouped by category: of the cell pairs the agent "
             "rendered identical, the fraction that truly belong to the same category. "
             "Low = it merged genuinely distinct categories into one value "
             "(over-merging); high = it kept distinct categories apart.",
        "r": "Pairwise over cells grouped by category: of the cell pairs that truly "
             "belong to the same category, the fraction the agent rendered identical. "
             "Low = formatting variants left unconverged (stray whitespace, case, or "
             "typos still split the category); high = every variant converged onto one "
             "form.",
    },
]

SOLVED_DESC = ("All-or-nothing: 1.0 iff both file gates pass and every dirt-type "
               "precision and recall is a perfect 1.0 — the continuous metrics above "
               "carry the gradient; this one makes 'fully clean' countable across tasks.")


def metric(name, desc, score, detail):
    return {"name": name, "description": desc, "score": score, "detail": detail}


def run_grade(output, original, truth, manifest):
    """(ok, reason, score) -- ok=False if the file can't be graded properly."""
    try:
        with open(output, newline="", encoding="utf-8") as f:
            header = csv.DictReader(f).fieldnames
    except Exception as e:
        return False, f"unreadable CSV: {e}", None
    if not header:
        return False, "no header row", None
    m = json.load(open(manifest, encoding="utf-8"))
    required = [m["key_column"]] + m.get("text_cols", []) + m.get("num_cols", [])
    missing = [c for c in required if c not in header]
    if missing:
        return False, f"missing required columns: {', '.join(missing)}", None
    try:
        return True, "ok", grade(original, truth, manifest, output)
    except Exception as e:
        return False, f"grader could not run: {e}", None


def dirt_metrics(score, blocked_by=None):
    """The ten dirt metrics (precision + recall for each of the five dirt types).

    Normal path (blocked_by=None): each metric carries its graded value and the
    underlying counts.
    Gated path (blocked_by=<gate name>): a gate upstream failed, so nothing was
    graded -- every metric is reported as a flat 0.0 whose detail names the gate
    that blocked it, keeping a downstream 0 traceable to the gate rather than
    mistaken for genuinely poor cleaning."""
    out = []
    for d in DIRT:
        if blocked_by is not None:
            blame = f"0.0 -- not graded: gate '{blocked_by}' failed"
            out.append(metric(f"{d['name']}_precision", f"{d['desc']} {d['p']}", 0.0, blame))
            out.append(metric(f"{d['name']}_recall", f"{d['desc']} {d['r']}", 0.0, blame))
            continue
        s = score["per_type"][d["name"]]
        out.append(metric(
            f"{d['name']}_precision", f"{d['desc']} {d['p']}", round(s["precision"], 3),
            f"precision={s['precision']:.3f} (TP={s['tp']}, FP={s['fp']})"))
        out.append(metric(
            f"{d['name']}_recall", f"{d['desc']} {d['r']}", round(s["recall"], 3),
            f"recall={s['recall']:.3f} (TP={s['tp']}, FN={s['fn']})"))
    return out


def build(output, original, truth, manifest):
    results = []

    # file_creation gate -- if it fails, nothing downstream can run, so every
    # later metric (the second gate included) is reported as a 0 that names this
    # gate, rather than being omitted from the array.
    if not os.path.isfile(output):
        results.append(metric("file_creation", GATES["file_creation"], 0.0,
                              f"no file at {output}"))
        results.append(metric("file_testability", GATES["file_testability"], 0.0,
                              "0.0 -- not run: gate 'file_creation' failed"))
        results += dirt_metrics(None, blocked_by="file_creation")
        results.append(metric("solved", SOLVED_DESC, 0.0,
                              "0.0 -- not graded: gate 'file_creation' failed"))
        return results

    results.append(metric("file_creation", GATES["file_creation"], 1.0,
                          "output CSV exists"))

    # file_testability gate -- same cascade: a 0 here fails the dirt-type
    # metrics, each reported as a 0 that names this gate.
    ok, reason, score = run_grade(output, original, truth, manifest)
    results.append(metric("file_testability", GATES["file_testability"],
                          1.0 if ok else 0.0, reason))
    if not ok:
        results += dirt_metrics(None, blocked_by="file_testability")
        results.append(metric("solved", SOLVED_DESC, 0.0,
                              "0.0 -- not graded: gate 'file_testability' failed"))
        return results

    results += dirt_metrics(score)
    # solved is judged on the RAW precision/recall values, not the rounded ones
    # reported above, so a 0.9996 rounded to 1.000 can't count as fully clean.
    imperfect = [t for t in DIRT_TYPES
                 if score["per_type"][t]["precision"] != 1.0
                 or score["per_type"][t]["recall"] != 1.0]
    results.append(metric(
        "solved", SOLVED_DESC, 0.0 if imperfect else 1.0,
        "fully clean" if not imperfect else "imperfect: " + ", ".join(imperfect)))
    return results


# ─── runner entry point ──────────────────────────────────────────────────────

def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    fdir = os.path.join(HERE, "fixtures", task_id)
    metrics = build(
        os.path.join(cell_cwd, "output", DELIVERABLE),
        os.path.join(fdir, "original.csv"),
        os.path.join(fdir, "truth.csv"),
        os.path.join(fdir, "manifest.json"),
    )

    tests = [
        {"name": m["name"], "score": float(m["score"]),
         "description": m.get("description", ""), "detail": m.get("detail", "")}
        for m in metrics
    ]
    result = {"schemaVersion": 1, "tests": tests}

    out_dir = os.path.dirname(os.path.abspath(result_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(f"wrote {len(tests)} test scores for task {task_id} to {result_path}")


if __name__ == "__main__":
    main()
