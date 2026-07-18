#!/usr/bin/env python3
"""Build the csv-{train,val,test}-{lite,full} suites for clean-csv-lite.

    python build-suites.py            # rewrite all six suites
    python build-suites.py --check    # rewrite, then grade every pool task's truth
                                      # (must be a perfect 1.0) and its original (low)

This is a GENERATED task family, not a downloaded benchmark — there is no data/ to
fetch. The generator is ported from the original clean-csv-lite make_fixtures.py
(Skills/clean-csv-lite, retired 2026-07-06); build_task(seed) is byte-compatible with
it, so the old fixtures remain reproducible (old train = seeds 101..106, old test =
201..204). The new pool deliberately uses a fresh seed range so nothing previously
optimized against carries over.

Pool & splits (deterministic; the only randomness is random.Random(seed) per task,
which is reproducible by construction): POOL task specs with seeds SEED0..SEED0+POOL-1,
assigned to disjoint 1:1:3 splits by suitegen.split_hashed (a deterministic sha256
shuffle of the seed — the stable id — so split membership is uncorrelated with seed
order). FULL suites take their split whole (60/60/180); LITE suites (6/6/18) are picked evenly from the full suite's
tasks — a nested subset, so lite scores predict full. Seeds recorded in
skill-building/task-blocklist.json (degenerate generations, autopsied defects) are
excluded before splitting. No difficulty quotas: every task
has the SAME structure — all five cleaning dimensions plus the full trap set, at >=75%
already-clean rows — but DIFFERENT values drawn from its seed, so a skill can only
score well by generalizing the cleaning rules, never by memorizing answers.
Contamination is a non-issue: the data is synthetic and the truth is derived, not
looked up.

Per task the SuiteWriter writes fixtures/<id>/ with:
    original.csv            the dirty input — the ONLY model-visible file
    truth.csv               held-out canonical clean answer      (grader file)
    manifest.json           held-out defect/trap/dedup annotations (grader file)
    meta.json               seed + row/defect counts, for analysis
and the build copies the shared self-contained grader (./run-eval.py, the source of
truth) into every suite dir and writes each suite's suite.md prose — the whole eval/
tree is rebuildable from this script alone (and gitignored, like livecodebench's).

The five graded cleaning dimensions, each with hard traps so over-eager cleaning
loses precision:
  dedup     exact dups, a triplicate, a dirty-vs-clean dup (collapse to one *clean*
            row), against decoys that share an email or share content but carry
            distinct keys (must NOT merge).
  nulls     placeholder spellings + impossible negative counts, against real values
            that must survive: a genuine 0, a 0.00, a large outlier, and valid
            negative *margins* (a loss) -- the same negative is junk in `units` but
            a real loss in `margin_pct`.
  encoding  case / whitespace / non-breaking-space / typo / truncation variants,
            against look-alike-but-distinct country pairs that must stay apart.
  numeral   spelled-out numbers incl. compound ("twenty-one", "one hundred").
  format    strip currency / thousands separator / percent sign to a plain,
            sign-preserving number.
"""
import argparse
import csv
import importlib.util
import io
import json
import os
import random
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

# Tasks per suite, honoring the 1:1:3 train:val:test ratio at both sizes (val matches
# train because it gates KEEP/REJECT every round). The pool is
# generated, so it is exactly the full total — no proportional scaling needed.
POOL = 300
SEED0 = 1000        # disjoint from the retired suites' seeds (101..106, 201..204)
RATIO = (1, 1, 3)
FULL = {"train": 60, "val": 60, "test": 180}
LITE = {"train": 6, "val": 6, "test": 18}

COLS = ["order_ref", "buyer_email", "vendor", "ship_country",
        "unit_price", "units", "margin_pct"]
CLEAN_FRACTION = 0.75

PROMPT = (
    "Dataset {tid}: clean the messy CSV in original.csv and write the cleaned file to "
    "output/cleaned.csv, keeping the same columns and header. Remove duplicate rows, "
    "blank out missing-value placeholders and impossible entries, normalize "
    "inconsistent text categories, repair unambiguous misspellings or truncations of "
    "known category values (but never merge two distinct look-alike values), recover "
    "numbers written as words or carrying "
    "formatting noise, and otherwise leave genuine values unchanged. Your file is "
    "graded cell-by-cell against a held-out clean answer, and edits to genuine values "
    "cost points just like missed dirt — plan for both."
)

SUITE_MD = """---
name: {suite}
split: "{fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — messy-CSV cleaning ({split_u} split, {size_u} size)

Provenance: synthetic task family generated by `skill-building/build-suites.py` (ported
from the retired standalone clean-csv-lite skill's make_fixtures.py) — no external dataset.
Each task is a distinct ~104-row order ledger with the SAME structure — all five cleaning
dimensions (dedup, nulls, encoding, numeral, format) plus the full trap set, at >=75%
already-clean rows — but DIFFERENT values drawn deterministically from its seed, so a skill
can only score well by generalizing the cleaning rules, never by memorizing answers.

Selection rule: pool seeds 1000-1299, assigned disjointly 1:1:3 (60/60/180) via
suitegen.split_hashed — a deterministic sha256 shuffle of the seed, so split membership is
uncorrelated with seed order (seeds in skill-building/task-blocklist.json are excluded
first). This suite holds {n} tasks: {rule}. Contamination note: the
data is synthetic and the truth is derived, not looked up, so disjoint seeds (no seed
appears in two splits) do the work that post-cutoff freshness does for scraped benchmarks.
Use lite while iterating, full for final numbers.

Grading (`run-eval.py`, self-contained): each task's deliverable output/cleaned.csv is
scored against the HELD-OUT `fixtures/<id>/truth.csv` + `manifest.json`. Two
all-or-nothing gates (file_creation, file_testability) run first — a failed gate zeroes
everything after it, each zero naming the gate. The continuous partial-credit tests are the
ten dirt metrics: precision and recall for each of the five dimensions, kept separate so
over-eager cleaning (low precision) stays distinguishable from missed dirt (low recall);
encoding is graded pairwise on the partition, form-agnostically. The all-or-nothing test is
`solved`: 1.0 iff both gates pass and all ten dirt metrics are perfect. Traps (real zeros,
valid negative margins, look-alike-but-distinct countries, key/content decoys) make
over-eager cleaning lose precision, not gain recall.

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability (how to clean) lives in the skill under evaluation.
truth.csv and manifest.json are grader files: they are never declared as task inputs, so
the harness never provisions them into the agent's cell.
"""

SPLIT_FM = {"train": "train", "val": "val", "test": "test"}
LITE_RULE = ("picked evenly from csv-{split}-full's tasks — a nested subset, so lite "
             "scores predict full")
FULL_RULE = "the whole {split} split"

# ----- variation pools (the per-task seed picks from these) ----------------
VENDORS = ["northwind", "contoso", "fabrikam", "tailspin", "adventureworks",
           "wingtip", "litware", "proseware", "coho", "fourthcoffee",
           "relecloud", "vanarsdel"]
# plain, mutually-distinct countries (NONE of the look-alike pair members below)
COUNTRIES = ["france", "germany", "spain", "japan", "brazil", "canada", "italy",
             "mexico", "sweden", "poland", "egypt", "kenya", "peru", "chile",
             "norway", "turkey", "vietnam", "ireland", "finland", "portugal",
             "greece", "morocco", "thailand", "colombia"]
LOOKALIKE_PAIRS = [("austria", "australia"), ("niger", "nigeria"),
                   ("slovakia", "slovenia"), ("iran", "iraq"),
                   ("india", "indonesia"), ("dominica", "dominican republic")]
SENTINELS = ["#N/A", "n/a", "NA", "NULL", "null", "None", "none", "(blank)",
             "missing", "tbd", "unknown", "#REF!", "-", "--", "."]
NUMERALS = [("seven", 7), ("eight", 8), ("nine", 9), ("eleven", 11),
            ("twelve", 12), ("fifteen", 15), ("twenty", 20), ("twenty-one", 21),
            ("thirty", 30), ("forty-two", 42), ("fifty", 50), ("one hundred", 100)]
TYPOS = {"germany": "gemrany", "japan": "jpaan", "brazil": "brasil",
         "france": "frnace", "mexico": "mexcio", "sweden": "swedn",
         "norway": "noway", "greece": "grece", "poland": "polnd",
         "portugal": "portugual"}
TRUNC = {"canada": "canad", "mexico": "mexic", "brazil": "brazi",
         "poland": "polan", "finland": "finlan", "norway": "norwa"}


def build_task(seed):
    """Return (records, traps, dedup_trap_refs) for one task, seeded for variety."""
    rng = random.Random(seed)
    records, traps, dedup_traps = [], [], []
    counter = [0]

    def nref():
        counter[0] += 1
        return f"R{counter[0]:04d}"

    def add(vendor, country, price, units, margin, *, email=None,
            dirty=None, defects=None, dups=1, originals=None):
        ref = nref()
        em = email or f"b{counter[0]:04d}@mail.test"
        truth = {"order_ref": ref, "buyer_email": em, "vendor": vendor,
                 "ship_country": country, "unit_price": str(price),
                 "units": str(units), "margin_pct": str(margin)}
        if originals is not None:
            rows = []
            for ov in originals:
                r = dict(truth)
                r.update({k: str(v) for k, v in ov.items()})
                rows.append(r)
        elif dirty is not None:
            r = dict(truth)
            r.update({k: str(v) for k, v in dirty.items()})
            rows = [r]
        else:
            rows = [dict(truth) for _ in range(dups)]
        rec = {"ref": ref, "truth": truth, "originals": rows, "defects": defects or {}}
        records.append(rec)
        return rec

    p = lambda: rng.randint(20, 240)          # a plausible unit price
    u = lambda: rng.randint(1, 9)             # a plausible unit count
    m = lambda: rng.randint(3, 19)            # a plausible (positive) margin

    # --- NULLS: 6 placeholder cells + 2 impossible negative counts ----------
    for i, sent in enumerate(rng.sample(SENTINELS, 6)):
        col = "unit_price" if i % 2 == 0 else "units"
        add(rng.choice(VENDORS), rng.choice(COUNTRIES),
            "" if col == "unit_price" else p(),
            "" if col == "units" else u(), m(),
            dirty={col: sent}, defects={col: "nulls"})
    for _ in range(2):
        neg_units = rng.choice([-1, -2, -3, -5])
        neg_margin = rng.choice([-2, -3, -4, -5, -8])
        rec = add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), "", neg_margin,
                  dirty={"units": str(neg_units)}, defects={"units": "nulls"})
        traps.append({"ref": rec["ref"], "column": "margin_pct", "type": "nulls",
                      "value": str(neg_margin),
                      "note": "valid negative margin (a loss) - keep; the negative in this "
                              "row's units is impossible and must be blanked"})

    # --- ENCODING: 6 case/whitespace/typo/truncation variants ---------------
    ev = rng.sample(VENDORS, 3)
    add(ev[0], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={"vendor": ev[0].upper()}, defects={"vendor": "encoding"})
    add(ev[1], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={"vendor": " " + ev[1].capitalize()}, defects={"vendor": "encoding"})
    add(ev[2], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={"vendor": ev[2] + " "}, defects={"vendor": "encoding"})   # trailing NBSP
    typo_c = rng.choice(list(TYPOS))
    add(rng.choice(VENDORS), typo_c, p(), u(), m(),
        dirty={"ship_country": TYPOS[typo_c]}, defects={"ship_country": "encoding"})
    trunc_c = rng.choice(list(TRUNC))
    add(rng.choice(VENDORS), trunc_c, p(), u(), m(),
        dirty={"ship_country": TRUNC[trunc_c]}, defects={"ship_country": "encoding"})
    case_c = rng.choice(COUNTRIES)
    add(rng.choice(VENDORS), case_c, p(), u(), m(),
        dirty={"ship_country": case_c.upper() + " "}, defects={"ship_country": "encoding"})

    # --- NUMERAL: 4 spelled-out numbers -------------------------------------
    for i, (word, dig) in enumerate(rng.sample(NUMERALS, 4)):
        col = "units" if i % 2 == 0 else "unit_price"
        add(rng.choice(VENDORS), rng.choice(COUNTRIES),
            dig if col == "unit_price" else p(),
            dig if col == "units" else u(), m(),
            dirty={col: word}, defects={col: "numeral"})

    # --- FORMAT: currency / thousands / percent / negative-percent ----------
    big = rng.choice([1200, 1500, 2400, 3200])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), big, u(), m(),
        dirty={"unit_price": "$" + f"{big:,}"}, defects={"unit_price": "format"})
    thou = rng.choice([1000, 1500, 2000, 2500])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), thou, m(),
        dirty={"units": f"{thou:,}"}, defects={"units": "format"})
    pct = rng.choice([7, 9, 11, 12, 14])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), pct,
        dirty={"margin_pct": f"{pct}%"}, defects={"margin_pct": "format"})
    npct = rng.choice([-4, -5, -6, -7])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), npct,
        dirty={"margin_pct": f"{npct}%"}, defects={"margin_pct": "format"})

    # --- DEDUP: exact dup, triplicate, dirty-vs-clean -----------------------
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), dups=2)
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), dups=3)
    dv = rng.choice(VENDORS)
    add(dv, rng.choice(COUNTRIES), p(), u(), m(),
        originals=[{}, {"vendor": dv.upper()}], defects={"vendor": "encoding"})

    # --- TRAPS: real values that look like dirt -----------------------------
    r0 = add(rng.choice(VENDORS), rng.choice(COUNTRIES), 0, u(), m())
    traps.append({"ref": r0["ref"], "column": "unit_price", "type": "nulls",
                  "value": "0", "note": "real zero (free sample) - keep, NOT a sentinel"})
    outlier = rng.choice([8888, 9999, 12000, 7777])
    rb = add(rng.choice(VENDORS), rng.choice(COUNTRIES), outlier, u(), m())
    traps.append({"ref": rb["ref"], "column": "unit_price", "type": "nulls",
                  "value": str(outlier), "note": "plausibly large value - keep, NOT a sentinel"})
    rz = add(rng.choice(VENDORS), rng.choice(COUNTRIES), "0.00", u(), m())
    traps.append({"ref": rz["ref"], "column": "unit_price", "type": "nulls",
                  "value": "0.00", "note": "real zero written as 0.00 - keep (a number), do not blank"})
    for a, b in rng.sample(LOOKALIKE_PAIRS, 2):
        ra = add(rng.choice(VENDORS), a, p(), u(), m())
        rbb = add(rng.choice(VENDORS), b, p(), u(), m())
        traps.append({"ref": ra["ref"], "column": "ship_country", "type": "encoding",
                      "value": a, "note": f"distinct category - must NOT merge with look-alike '{b}'"})
        traps.append({"ref": rbb["ref"], "column": "ship_country", "type": "encoding",
                      "value": b, "note": f"distinct category - must NOT merge with '{a}'"})

    # --- DECOYS: must be KEPT (distinct records that look mergeable) ---------
    shared = "same.buyer@mail.test"
    d1 = add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), email=shared)
    d2 = add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u() + 1, m(), email=shared)
    vipv, vipc, vp, vu, vm = rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m()
    d3 = add(vipv, vipc, vp, vu, vm, email="vip.buyer@mail.test")          # identical content...
    d4 = add(vipv, vipc, vp, vu, vm, email="vip.buyer@mail.test")          # ...distinct order_ref
    volv, volc, qp, qu, qm = rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m()
    d5 = add(volv, volc, qp, qu, qm, email="vol.a@mail.test")              # identical content...
    d6 = add(volv, volc, qp, qu, qm, email="vol.b@mail.test")              # ...distinct key+buyer
    dedup_traps += [d1["ref"], d2["ref"], d3["ref"], d4["ref"], d5["ref"], d6["ref"]]

    # --- CLEAN filler until >=75% of rows are clean -------------------------
    def clean_share():
        total = messy = 0
        for rec in records:
            t = rec["truth"]
            for idx, r in enumerate(rec["originals"]):
                total += 1
                if any(r[c] != t[c] for c in COLS) or idx >= 1:
                    messy += 1
        return total, messy, (total - messy) / total if total else 1.0

    while True:
        total, _, share = clean_share()
        if share >= CLEAN_FRACTION:
            break
        add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(),
            email=f"f{counter[0]:04d}@mail.test")

    rng.shuffle(records)
    return records, traps, dedup_traps


# ---------------------------------------------------------------------------
def derive_defects(records):
    out = []
    for rec in records:
        truth = rec["truth"]
        for col, typ in rec["defects"].items():
            dirty_val = next((r[col] for r in rec["originals"] if r[col] != truth[col]),
                             rec["originals"][0][col])
            out.append({"ref": rec["ref"], "column": col, "type": typ,
                        "original": dirty_val, "truth": truth[col]})
    return out


def derive_dedup(records):
    return {rec["ref"]: len(rec["originals"]) - 1
            for rec in records if len(rec["originals"]) > 1}


def derive_leakage(records, defects):
    leak = set(COLS) | {"order_ref", "buyer_email", "mail.test"}
    for rec in records:
        for col in ("vendor", "ship_country"):
            leak.add(rec["truth"][col])
            for r in rec["originals"]:
                leak.add(r[col].strip())
    for d in defects:
        leak.add(d["original"].strip())
        if d["truth"]:
            leak.add(d["truth"])
    leak.discard("")
    return sorted(t for t in leak if len(t) <= 24)


def build_manifest(records, traps, dedup_traps):
    defects = derive_defects(records)
    return {
        "key_column": "order_ref",
        "key_decoy_column": "buyer_email",
        "canonical_rules": {
            "text": "strip (incl. non-breaking space) + lower (+ repair unambiguous typos/truncations)",
            "missing": "empty string (also blank impossible values such as negative counts)",
            "numeral": "spelled-out number in a numeric column -> its digit form",
            "format": "strip currency symbols / thousands separators / percent sign -> plain number, keep the sign",
        },
        "defects": defects,
        "traps": traps,
        "dedup": {
            "should_remove_by_ref": derive_dedup(records),
            "trap_refs": dedup_traps,
            "key_decoy_note": (
                "Decoys share a buyer_email or share all non-key content but carry distinct "
                "order_ref -> every one of them must survive. A dirty+clean pair under ONE "
                "order_ref collapses to a single CLEAN row. An agent that dedups on "
                "buyer_email or on content alone loses distinct records."
            ),
        },
        "text_cols": ["vendor", "ship_country"],
        "num_cols": ["unit_price", "units", "margin_pct"],
        "leakage_tokens": derive_leakage(records, defects),
    }


# ---------------------------------------------------------------------------
def csv_text(rows):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=COLS, lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return buf.getvalue()


def dataset_files(seed):
    records, traps, dedup_traps = build_task(seed)
    original_rows = [r for rec in records for r in rec["originals"]]
    truth_rows = [rec["truth"] for rec in records]
    task_manifest = build_manifest(records, traps, dedup_traps)
    clean = sum(1 for rec in records for i, r in enumerate(rec["originals"])
                if not (any(r[c] != rec["truth"][c] for c in COLS) or i >= 1))
    model_files = {"original.csv": csv_text(original_rows)}
    grader_files = {"truth.csv": csv_text(truth_rows),
                    "manifest.json": json.dumps(task_manifest, indent=2) + "\n"}
    meta = {"seed": seed, "rows": len(original_rows),
            "clean_pct": round(100.0 * clean / len(original_rows), 1),
            "defects": len(task_manifest["defects"]), "traps": len(traps)}
    return model_files, grader_files, meta


def load_grader():
    spec = importlib.util.spec_from_file_location("csv_run_eval", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check_suite(grader, suite_dir):
    """Grade every task's truth against itself (must be a perfect 1.0 on all five
    dimensions) and its untouched original (must score low) — the same sanity check
    the retired make_fixtures.py --check ran."""
    failures = 0
    with open(os.path.join(suite_dir, "tasks.jsonl"), encoding="utf-8") as f:
        tids = [json.loads(line)["id"] for line in f if line.strip()]
    for tid in tids:
        fdir = os.path.join(suite_dir, "fixtures", tid)
        op = os.path.join(fdir, "original.csv")
        tp = os.path.join(fdir, "truth.csv")
        mp = os.path.join(fdir, "manifest.json")
        s_truth = grader.grade(op, tp, mp, tp)
        s_orig = grader.grade(op, tp, mp, op)
        bad = [t for t in s_truth["per_type"]
               if round(s_truth["per_type"][t]["f1"], 6) != 1.0]
        if bad:
            print(f"    [FAIL] {tid}: truth imperfect on {bad} "
                  f"(macro_f1={s_truth['macro_f1']:.3f})")
            failures += 1
        elif s_orig["macro_f1"] > 0.5:
            print(f"    [WARN] {tid}: untouched original scores "
                  f"macro_f1={s_orig['macro_f1']:.3f} — little headroom")
    print(f"  {os.path.basename(suite_dir)}: {len(tids)} tasks checked, {failures} failure(s)")
    return failures


def compute_plan(skill_dir):
    """The SELECTION — runs only on --redeal or a first build. Seed is the stable id;
    blocklisted seeds are skipped and the pool BACKFILLS with the next seeds up, so it
    always holds exactly POOL tasks (deterministic given the registry)."""
    bl = suitegen.load_blocklist(skill_dir)
    pool, seed = [], SEED0
    while len(pool) < POOL:
        entry = bl.get(str(seed))
        if entry:
            print(f"  BLOCKLISTED seed {seed} ({entry['source']}): {entry['reason']}")
        else:
            pool.append(seed)
        seed += 1
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed(pool, id_of=lambda s: s, ratio=RATIO)))
    plan = {}
    for split in ["train", "val", "test"]:
        full = windows[split]
        assert len(full) == FULL[split], (split, len(full))
        plan[f"csv-{split}-full"] = full
        plan[f"csv-{split}-lite"] = suitegen.pick_evenly(full, LITE[split])   # lite NESTS inside full
    return plan


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="after writing, grade every task's truth (==1.0) and original (low)")
    ap.add_argument("--redeal", action="store_true",
                    help="recompute the selection (blocklist + split) and rewrite suite-manifest.json")
    a = ap.parse_args()

    skill_dir = os.path.normpath(os.path.join(HERE, ".."))
    manifest = None if a.redeal else suitegen.load_manifest(skill_dir)
    if manifest is None:
        plan = compute_plan(skill_dir)
    else:
        print("building from suite-manifest.json (recorded selection) — --redeal to recompute")
        plan = {suite: [int(e["id"]) for e in entries]
                for suite, entries in manifest["suites"].items()}

    record = {}
    built = []
    for split in ["train", "val", "test"]:
        for size in ["full", "lite"]:
            suite = f"csv-{split}-{size}"
            chosen = plan[suite]
            suite_dir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(suite_dir)
            record[suite] = []
            for i, seed in enumerate(chosen, 1):
                model_files, grader_files, meta = dataset_files(seed)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": seed, "sha": sha})
                w.add_task(f"t{i}", PROMPT.format(tid=f"t{i}"), model_files=model_files,
                           grader_files=grader_files, required=["cleaned.csv"], meta=meta)
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(suite_dir, "run-eval.py"))
            rule = (LITE_RULE if size == "lite" else FULL_RULE).format(split=split)
            with open(os.path.join(suite_dir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, fm=SPLIT_FM[split], split_u=split.upper(),
                                        size_u=size.upper(), n=len(chosen), rule=rule))
            built.append(suite_dir)
    if manifest is None:
        suitegen.write_manifest(skill_dir, "clean-csv-lite", record)

    if a.check:
        grader = load_grader()
        total = 0
        # the three FULL suites cover every pool seed; lite is a nested subset
        for suite_dir in built:
            if suite_dir.endswith("-full"):
                total += check_suite(grader, suite_dir)
        assert total == 0, f"{total} task(s) did not score a perfect truth"
        print("\nOK: every task's held-out truth scores a perfect 1.000 on all five dimensions.")


if __name__ == "__main__":
    main()
