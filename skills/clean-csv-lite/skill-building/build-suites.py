#!/usr/bin/env python3
"""Build the csv-{train,val,test}-{lite,full} suites for clean-csv-lite.

    python build-suites.py            # rewrite all six suites
    python build-suites.py --check    # rewrite, then grade every pool task's truth
                                      # (must be a perfect 1.0) and its original (must be 0)

This is a GENERATED task family, not a downloaded benchmark — there is no data/ to
fetch. The task structure descends from the original clean-csv-lite make_fixtures.py
(Skills/clean-csv-lite, retired 2026-07-06).

Pool & splits (deterministic; the only randomness is random.Random(seed) per task,
which is reproducible by construction): POOL task specs with seeds SEED0..SEED0+POOL-1,
assigned to disjoint 1:1:3 splits by suitegen.split_hashed (a deterministic sha256
shuffle of the seed — the stable id — so split membership is uncorrelated with seed
order). FULL suites take their split whole (60/60/180); LITE suites (6/6/18) are picked
evenly from the full suite's tasks — a nested subset, so lite scores predict full. Seeds
recorded in
skill-building/task-blocklist.json (degenerate generations, autopsied defects) are
excluded before splitting. No difficulty quotas: every task has the SAME structure — all
five cleaning dimensions plus the full trap set, at >=75% already-clean rows.

Vocabulary is disjoint across splits (THEMES): column names, vendors, countries, look-alike
pairs, placeholder spellings, number words, misspellings and currency symbols. Until
2026-12 all splits drew from one small pool, and six training tasks already contained every
placeholder, number word and look-alike pair of the validation and test suites, so a skill
that simply listed them scored like one that stated the rule. Tasks within a split still
share vocabulary; across splits only the rules carry over.
Contamination is a non-issue: the data is synthetic and the truth is derived, not
looked up.

Per task the SuiteWriter writes fixtures/<id>/ with:
    original.csv            the dirty input — the ONLY model-visible file
    truth.csv               held-out canonical clean answer      (grader file)
    manifest.json           held-out planted-defect annotations   (grader file)
    meta.json               seed + row/defect counts, for analysis
and the build copies the shared self-contained grader (./run-eval.py, the source of
truth) into every suite dir and writes each suite's suite.md prose — the whole eval/
tree is rebuildable from this script alone (and gitignored, like livecodebench's).

The five graded cleaning dimensions (columns named as in the train theme), each with hard
traps so over-eager cleaning costs points:
  dedup     exact dups, a triplicate, a dirty-vs-clean dup (collapse to one *clean*
            row), against decoys that share an email or share content but carry
            distinct keys (must NOT merge).
  nulls     placeholder spellings + impossible negative counts, against real values
            that must survive: a genuine 0, a 0.00, a large outlier, and valid
            negative *margins* (a loss) -- the same negative is junk in `units` but
            a real loss in `margin_pct`.
  encoding  case / whitespace / non-breaking-space / typo / truncation variants of
            values that occur correctly elsewhere in the file, against
            look-alike-but-distinct country pairs that must stay apart.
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

Provenance: synthetic task family generated by `skill-building/build-suites.py` — no
external dataset. Each task is a distinct ~104-row ledger with the SAME structure — all five
cleaning dimensions (dedup, nulls, encoding, numeral, format) plus the full trap set, at
>=75% already-clean rows — with values drawn deterministically from its seed. Train, val and
test draw from disjoint vocabularies (column names, vendors, countries, look-alike pairs,
placeholder spellings, number words, misspellings, currency symbol), so only the cleaning
rules carry over from one split to another, not lists of values. Tasks within one split do
share vocabulary.

Selection rule: pool seeds 1000-1299, assigned disjointly 1:1:3 (60/60/180) via
suitegen.split_hashed — a deterministic sha256 shuffle of the seed, so split membership is
uncorrelated with seed order (seeds in skill-building/task-blocklist.json are excluded
first). This suite holds {n} tasks: {rule}. Contamination note: the
data is synthetic and the truth is derived, not looked up, so disjoint seeds and
vocabularies do the work that post-cutoff freshness does for scraped benchmarks.
Use lite while iterating, full for final numbers.

Grading (`run-eval.py`, self-contained): each task's deliverable output/cleaned.csv is
scored against the HELD-OUT `fixtures/<id>/truth.csv` + `manifest.json`. Five continuous
tests, one per dimension, each max(0, (planted defects fixed - genuine values damaged) /
planted defects): the untouched input and an empty file score 0, and damaging a genuine
value costs as much as missing a defect. Encoding accepts any consistent casing of the right
category, not a merged or relabelled one. The all-or-nothing test is `solved`: 1.0 iff all
five are perfect and the columns are unchanged. Traps (real zeros, valid negative
percentages, look-alike-but-distinct countries, key/content decoys) are genuine values, so
over-eager cleaning pays for them. A missing or malformed file scores 0 on all six; a broken
fixture makes the grader exit with code 3 instead (infrastructure, not a zero).

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability (how to clean) lives in the skill under evaluation.
truth.csv and manifest.json are grader files: they are never declared as task inputs, so
the harness never provisions them into the agent's cell.
"""

SPLIT_FM = {"train": "train", "val": "val", "test": "test"}
LITE_RULE = ("picked evenly from csv-{split}-full's tasks — a nested subset, so lite "
             "scores predict full")
FULL_RULE = "the whole {split} split"

# ----- variation pools: one THEME per split, sharing no value with the others -------------
# (roles: key, email, category, place, price — 0 is legitimate; count — negatives are
# impossible; pct — negatives are legitimate). Countries exclude every look-alike member.
THEMES = {
    "train": {
        "cols": ["order_ref", "buyer_email", "vendor", "ship_country", "unit_price", "units", "margin_pct"],
        "key": "R{:04d}", "mail": "mail.test", "currency": "$",
        "vendors": ["northwind", "contoso", "fabrikam", "tailspin", "wingtip", "litware", "proseware", "coho"],
        "countries": ["france", "germany", "spain", "japan", "brazil", "canada", "italy", "mexico",
                      "sweden", "poland", "egypt", "kenya"],
        "lookalikes": [("austria", "australia"), ("niger", "nigeria"), ("slovakia", "slovenia"), ("iran", "iraq")],
        "sentinels": ["n/a", "NULL", "unknown", "-", "tbd", "(blank)", "#REF!", "missing", "nil", "???"],
        "numerals": [("seven", 7), ("nine", 9), ("eleven", 11), ("eighteen", 18), ("twenty-one", 21),
                     ("thirty-five", 35), ("fifty", 50), ("one hundred", 100)],
        "typos": {"germany": "gemrany", "japan": "jpaan", "brazil": "brasil", "france": "frnace",
                  "mexico": "mexcio", "sweden": "swedn", "poland": "polnd"},
        "trunc": {"canada": "canad", "mexico": "mexic", "brazil": "brazi", "poland": "polan"},
    },
    "val": {
        "cols": ["invoice_no", "contact_email", "reseller", "billing_country", "seat_price", "seats", "growth_pct"],
        "key": "INV-{:04d}", "mail": "post.test", "currency": "€",
        "vendors": ["fourthcoffee", "relecloud", "vanarsdel", "adventureworks", "lucerne", "margie",
                    "treyresearch", "woodgrove"],
        "countries": ["peru", "chile", "norway", "turkey", "vietnam", "finland", "portugal", "greece",
                      "morocco", "thailand", "colombia", "hungary"],
        "lookalikes": [("india", "indonesia"), ("dominica", "dominican republic"), ("gambia", "zambia"),
                       ("mauritius", "mauritania")],
        "sentinels": ["NA", "none", "--", "not available", "?", "#VALUE!", "pending", "(null)", "undefined", "TBC"],
        "numerals": [("eight", 8), ("twelve", 12), ("sixteen", 16), ("twenty-seven", 27), ("thirty", 30),
                     ("forty-two", 42), ("sixty", 60), ("two hundred", 200)],
        "typos": {"norway": "nroway", "greece": "grece", "portugal": "portugual", "vietnam": "veitnam",
                  "colombia": "colmobia", "thailand": "thialand", "finland": "finlnad"},
        "trunc": {"finland": "finlan", "norway": "norwa", "morocco": "morocc", "hungary": "hungar"},
    },
    "test": {
        "cols": ["session_id", "host_email", "provider", "venue_country", "entry_fee", "attendees", "change_pct"],
        "key": "S{:05d}", "mail": "inbox.test", "currency": "£",
        "vendors": ["bluepeak", "cedarline", "dunmore", "eastgate", "fairholt", "greenmoor", "harborview",
                    "ironleaf", "juniperco", "kestrel", "larkfield", "millbrook"],
        "countries": ["argentina", "belgium", "denmark", "israel", "jordan", "lebanon", "netherlands",
                      "pakistan", "philippines", "romania", "singapore", "tunisia", "ukraine", "bulgaria",
                      "croatia", "ecuador"],
        "lookalikes": [("mali", "malawi"), ("paraguay", "uruguay"), ("guinea", "guyana"), ("iceland", "ireland"),
                       ("north korea", "south korea"), ("latvia", "lithuania")],
        "sentinels": ["#N/A", "NaN", "N.A.", "...", ".", "not provided", "<empty>", "#DIV/0!", "not recorded",
                      "no data", "unspecified", "xxx", "void", "*"],
        "numerals": [("fourteen", 14), ("fifteen", 15), ("seventeen", 17), ("nineteen", 19), ("twenty", 20),
                     ("thirty-three", 33), ("forty", 40), ("seventy-five", 75), ("eighty-eight", 88),
                     ("ninety", 90), ("one hundred fifty", 150), ("three hundred", 300)],
        "typos": {"argentina": "argentnia", "belgium": "beligum", "denmark": "denamrk", "netherlands": "nehterlands",
                  "pakistan": "pakstian", "philippines": "phillipines", "romania": "romaina",
                  "singapore": "singapoer", "tunisia": "tunsiia", "ukraine": "ukriane"},
        "trunc": {"argentina": "argentin", "denmark": "denmar", "pakistan": "pakista", "singapore": "singapor",
                  "croatia": "croati", "tunisia": "tunisi"},
    },
}


def theme_values(theme):
    """Everything a skill could memorize from a theme, case-folded."""
    return {v.casefold() for v in [
        *theme["cols"], theme["mail"], theme["currency"], *theme["vendors"], *theme["countries"],
        *(c for pair in theme["lookalikes"] for c in pair), *theme["sentinels"], *(w for w, _ in theme["numerals"]),
        *theme["typos"].values(), *theme["trunc"].values()]}


def build_task(seed, theme):
    """The task's records, seeded for variety over its split's vocabulary."""
    rng = random.Random(seed)
    KEY, EMAIL, VENDOR, COUNTRY, PRICE, COUNT, PCT = COLS = theme["cols"]
    VENDORS, COUNTRIES, mail = theme["vendors"], theme["countries"], theme["mail"]
    records = []
    counter = [0]

    def nref():
        counter[0] += 1
        return theme["key"].format(counter[0])

    def add(vendor, country, price, units, margin, *, email=None,
            dirty=None, defects=None, dups=1, originals=None):
        ref = nref()
        em = email or f"b{counter[0]:04d}@{mail}"
        truth = dict(zip(COLS, [ref, em, vendor, country, str(price), str(units), str(margin)]))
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
        records.append({"ref": ref, "truth": truth, "originals": rows, "defects": defects or {}})

    p = lambda: rng.randint(20, 240)          # a plausible unit price
    u = lambda: rng.randint(1, 9)             # a plausible unit count
    m = lambda: rng.randint(3, 19)            # a plausible (positive) margin

    # --- NULLS: 6 placeholder cells + 2 impossible negative counts (each beside a
    # legitimate negative percentage) ----------------------------------------
    for i, sent in enumerate(rng.sample(theme["sentinels"], 6)):
        col = PRICE if i % 2 == 0 else COUNT
        add(rng.choice(VENDORS), rng.choice(COUNTRIES),
            "" if col == PRICE else p(),
            "" if col == COUNT else u(), m(),
            dirty={col: sent}, defects={col: "nulls"})
    for _ in range(2):
        neg_units = rng.choice([-1, -2, -3, -5])
        neg_margin = rng.choice([-2, -3, -4, -5, -8])
        add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), "", neg_margin,
            dirty={COUNT: str(neg_units)}, defects={COUNT: "nulls"})

    # --- ENCODING: 6 case/whitespace/typo/truncation variants ---------------
    ev = rng.sample(VENDORS, 3)
    add(ev[0], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={VENDOR: ev[0].upper()}, defects={VENDOR: "encoding"})
    add(ev[1], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={VENDOR: " " + ev[1].capitalize()}, defects={VENDOR: "encoding"})
    add(ev[2], rng.choice(COUNTRIES), p(), u(), m(),
        dirty={VENDOR: ev[2] + " "}, defects={VENDOR: "encoding"})   # trailing NBSP
    typo_c = rng.choice(list(theme["typos"]))
    add(rng.choice(VENDORS), typo_c, p(), u(), m(),
        dirty={COUNTRY: theme["typos"][typo_c]}, defects={COUNTRY: "encoding"})
    trunc_c = rng.choice(list(theme["trunc"]))
    add(rng.choice(VENDORS), trunc_c, p(), u(), m(),
        dirty={COUNTRY: theme["trunc"][trunc_c]}, defects={COUNTRY: "encoding"})
    case_c = rng.choice(COUNTRIES)
    add(rng.choice(VENDORS), case_c, p(), u(), m(),
        dirty={COUNTRY: case_c.upper() + " "}, defects={COUNTRY: "encoding"})

    # --- NUMERAL: 4 spelled-out numbers -------------------------------------
    for i, (word, dig) in enumerate(rng.sample(theme["numerals"], 4)):
        col = COUNT if i % 2 == 0 else PRICE
        add(rng.choice(VENDORS), rng.choice(COUNTRIES),
            dig if col == PRICE else p(),
            dig if col == COUNT else u(), m(),
            dirty={col: word}, defects={col: "numeral"})

    # --- FORMAT: currency / thousands / percent / negative-percent ----------
    big = rng.choice([1200, 1500, 2400, 3200])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), big, u(), m(),
        dirty={PRICE: theme["currency"] + f"{big:,}"}, defects={PRICE: "format"})
    thou = rng.choice([1000, 1500, 2000, 2500])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), thou, m(),
        dirty={COUNT: f"{thou:,}"}, defects={COUNT: "format"})
    pct = rng.choice([7, 9, 11, 12, 14])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), pct,
        dirty={PCT: f"{pct}%"}, defects={PCT: "format"})
    npct = rng.choice([-4, -5, -6, -7])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), npct,
        dirty={PCT: f"{npct}%"}, defects={PCT: "format"})

    # --- DEDUP: exact dup, triplicate, dirty-vs-clean -----------------------
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), dups=2)
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), dups=3)
    dv = rng.choice(VENDORS)
    add(dv, rng.choice(COUNTRIES), p(), u(), m(),
        originals=[{}, {VENDOR: dv.upper()}], defects={VENDOR: "encoding"})

    # --- TRAPS: real values that look like dirt: a free item, a large outlier, a zero
    # written 0.00, and both members of two look-alike pairs -------------------
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), 0, u(), m())
    outlier = rng.choice([8888, 9999, 12000, 7777])
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), outlier, u(), m())
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), "0.00", u(), m())
    for a, b in rng.sample(theme["lookalikes"], 2):
        add(rng.choice(VENDORS), a, p(), u(), m())
        add(rng.choice(VENDORS), b, p(), u(), m())

    # --- DECOYS: must be KEPT (distinct records that look mergeable) ---------
    shared = f"same.buyer@{mail}"
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m(), email=shared)
    add(rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u() + 1, m(), email=shared)
    vipv, vipc, vp, vu, vm = rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m()
    add(vipv, vipc, vp, vu, vm, email=f"vip.buyer@{mail}")          # identical content...
    add(vipv, vipc, vp, vu, vm, email=f"vip.buyer@{mail}")          # ...distinct order_ref
    volv, volc, qp, qu, qm = rng.choice(VENDORS), rng.choice(COUNTRIES), p(), u(), m()
    add(volv, volc, qp, qu, qm, email=f"vol.a@{mail}")              # identical content...
    add(volv, volc, qp, qu, qm, email=f"vol.b@{mail}")              # ...distinct key+buyer

    # --- ANCHORS: every misspelled category also occurs correctly at least twice, so the
    # file itself shows which spelling to converge on -------------------------
    for col in (VENDOR, COUNTRY):
        for want in sorted({r["truth"][col] for r in records if r["defects"].get(col) == "encoding"}):
            while sum(o[col] == want for r in records for o in r["originals"]) < 2:
                add(want if col == VENDOR else rng.choice(VENDORS),
                    want if col == COUNTRY else rng.choice(COUNTRIES), p(), u(), m())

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
            email=f"f{counter[0]:04d}@{mail}")

    rng.shuffle(records)
    return records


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


def build_manifest(records, cols):
    return {
        "key_column": cols[0],
        "text_cols": cols[2:4],
        "num_cols": cols[4:],
        "defects": derive_defects(records),
    }


# ---------------------------------------------------------------------------
def csv_text(rows, cols):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=cols, lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return buf.getvalue()


def dataset_files(seed, split):
    cols = THEMES[split]["cols"]
    records = build_task(seed, THEMES[split])
    original_rows = [r for rec in records for r in rec["originals"]]
    task_manifest = build_manifest(records, cols)
    clean = sum(1 for rec in records for i, r in enumerate(rec["originals"])
                if not (any(r[c] != rec["truth"][c] for c in cols) or i >= 1))
    model_files = {"original.csv": csv_text(original_rows, cols)}
    grader_files = {"truth.csv": csv_text([rec["truth"] for rec in records], cols),
                    "manifest.json": json.dumps(task_manifest, indent=2, ensure_ascii=False) + "\n"}
    meta = {"seed": seed, "rows": len(original_rows),
            "clean_pct": round(100.0 * clean / len(original_rows), 1),
            "defects": len(task_manifest["defects"])}
    return model_files, grader_files, meta


def load_grader():
    spec = importlib.util.spec_from_file_location("csv_run_eval", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check_suite(grader, suite_dir):
    """Every task's truth must score a perfect 1.0 on all tests and its untouched original
    a 0 on all of them."""
    failures = 0
    with open(os.path.join(suite_dir, "tasks.jsonl"), encoding="utf-8") as f:
        tids = [json.loads(line)["id"] for line in f if line.strip()]
    for tid in tids:
        fdir = os.path.join(suite_dir, "fixtures", tid)
        for name, want in [("truth.csv", 1.0), ("original.csv", 0.0)]:
            bad = {t["name"]: t["score"] for t in grader.grade(fdir, os.path.join(fdir, name)) if t["score"] != want}
            if bad:
                print(f"    [FAIL] {tid}: {name} should score {want} everywhere, got {bad}")
                failures += 1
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
    suitegen.assert_disjoint(windows.values(), lambda s: s, "seed")
    return plan


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="after writing, grade every task's truth (==1.0) and original (==0)")
    ap.add_argument("--redeal", action="store_true",
                    help="recompute the selection (blocklist + split) and rewrite suite-manifest.json")
    a = ap.parse_args()

    suitegen.assert_disjoint([theme_values(t) for t in THEMES.values()], lambda v: v, "vocabulary value")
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
                model_files, grader_files, meta = dataset_files(seed, split)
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
        assert total == 0, f"{total} check(s) failed"
        print("\nOK: every task's held-out truth scores 1.0 and its untouched original 0.0 on all tests.")


if __name__ == "__main__":
    main()
