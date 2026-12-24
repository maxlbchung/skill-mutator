#!/usr/bin/env python3
"""Build the ssb-{train,val,test}-{lite,medium} suites from SpreadsheetBench (verified 400).

    python build-suites.py            # reproduce the committed suite-manifest.json exactly
    python build-suites.py --redeal   # recompute the selection (blocklist + gold checks +
                                      # split) and rewrite the manifest — an explicit act

The manifest (skill-building/suite-manifest.json, committed) records the OUTCOME of the
curation — which instances, in which suite, in what order, with content hashes and the
measured no-op floor — so anyone can clone the repo, re-download the raw data, and rebuild
the exact suites without re-running selection; drifted upstream data fails loudly.

Source: SpreadsheetBench (Ma et al., NeurIPS 2024, arXiv 2406.14991; CC-BY-SA-4.0), the
expert-verified 400-instance subset released Dec 2025 on HuggingFace:

    curl -L -o data/spreadsheetbench_verified_400.tar.gz \
      https://huggingface.co/datasets/KAKA22/SpreadsheetBench/resolve/main/spreadsheetbench_verified_400.tar.gz
    tar -xzf data/spreadsheetbench_verified_400.tar.gz -C data
    (ETag 7619cf0b17433c0d130076f3ec3414af38c88631dbcca459fad82080cdabaa0f, 14,958,255 bytes)

400 real spreadsheet-manipulation requests scraped from Excel forums, each with ONE
verified test case: {No.}_{id}_init.xlsx (the user's workbook) and {No.}_{id}_golden.xlsx
(the correct result), plus an answer position (sheet + cell range(s)) where the result
must appear. (The original 912-instance release has three test cases per instruction; the
verified subset ships one, expert-checked.) This build:

  - CANONICALIZES each instance's answer position at build time (canonical_segments):
    the raw strings are messy — stray/unbalanced quotes, sheet names containing commas,
    multi-range lists, whole-column ranges — so the parsed (sheet, range, bounds)
    segments are frozen into each task's gold.json (whole-column/row ranges clamped to
    the golden sheet's used range) and the grader never re-parses them. Instances whose
    position cannot be canonicalized against the golden workbook are dropped and
    blocklisted;
  - keeps only instances every answer cell of which has a READABLE CACHED VALUE in the
    golden workbook (openpyxl data_only=True; a formula cell with no cached value cannot
    be graded without Excel/LibreOffice recalculation — dropped and blocklisted), and
    drops answer ranges above MAX_CELLS cells (grading cost outlier);
  - VERIFIES every pooled instance with the real grader: the golden workbook itself must
    score solved=1.0 (self-consistency of key + segments) and the UNTOUCHED init workbook
    must NOT (a no-op that already passes cannot discriminate; the share of answer cells it
    already has right is recorded as `floor` — a covariate for the deal, not a score: the
    grader's cell_accuracy counts only cells that change, so a no-op scores 0) — failures are dropped AND recorded in
    skill-building/task-blocklist.json (suitegen.record_faulty), alongside instances the
    upstream `exclude` annotation flags, instances flagged by the LLM spec audit
    (audit-tasks.mjs), or by hand; blocklisted ids are excluded from the pool before
    splitting, permanently;
  - splits 1:1:3 via suitegen.split_hashed_trainval: the TEST window is a deterministic
    sha256 shuffle of the stable id (the dataset `id`) cut exactly as split_hashed cuts
    it, so test membership never moves when train/val are re-cut; the train+val
    remainder is dealt round-robin 1:1 in ((instruction_type, floor), salted sha256)
    order, so train and val carry matched manipulation-type mixes and floor profiles.
    Val matches train in size because it gates KEEP/REJECT every round;
  - tiers: medium = 20/20/60 picked evenly from the covariate-ordered windows; lite =
    6/6/18 picked evenly FROM MEDIUM (a nested, stratified subset) — iterate on lite,
    report on medium.

Each task ships input.xlsx (the init workbook, model-visible, BINARY — copied next to the
SuiteWriter's text fixtures and appended to the task's inputs) and hides golden.xlsx +
gold.json (canonical segments + sha256 of both binaries, so the manifest's content hash
covers the spreadsheets). The whole eval/ tree is rebuildable from this script alone
(fixtures, suite.md prose, and the grader copied from skill-building/run-eval.py — the
source of truth). eval/ and data/ are gitignored; the manifest makes the build
reproducible.
"""

import hashlib
import importlib.util
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

DATA = os.path.join(HERE, "data", "spreadsheetbench_verified_400")
EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER_SRC = os.path.join(HERE, "run-eval.py")

RATIO = (1, 1, 3)
MEDIUM = {"train": 20, "val": 20, "test": 60}
LITE = {"train": 6, "val": 6, "test": 18}
MAX_CELLS = 50_000  # answer ranges above this are grading-cost outliers (2 of 400)

PROMPT = (
    "Task {tid}: instruction.txt holds a real spreadsheet user's request, exactly as they "
    "wrote it; input.xlsx is their workbook; answer_position.txt names the sheet(s) and "
    "cell range(s) where the result must end up. Perform the requested manipulation on "
    "input.xlsx and save the resulting workbook to output/output.xlsx with the results in "
    "place at the stated answer position(s). Grading opens your workbook WITHOUT "
    "recalculating formulas and compares CACHED cell values inside the answer range(s) "
    "against a reference (numbers rounded to 2 decimals, dates as Excel serial numbers, "
    "empty string and blank equivalent); a formula written without a cached result reads "
    "as blank, so store literal computed values. Cells outside the answer range(s) are "
    "not examined."
)

SUITE_MD = """---
name: {suite}
split: "{split_fm}"
runner: ["python", "run-eval.py"]
---

# {suite} — SpreadsheetBench real-world spreadsheet manipulation ({split_u} split, {size_u} size)

Source: SpreadsheetBench (Ma et al., NeurIPS 2024, arXiv 2406.14991; CC-BY-SA-4.0), the
expert-verified 400-instance subset (HuggingFace KAKA22/SpreadsheetBench,
spreadsheetbench_verified_400.tar.gz, Dec 2025). Real manipulation requests from Excel
forums — cell-level (formulas, extraction, counting) and sheet-level (restructuring,
filtering, merging) — each with one verified test case: an init workbook and a golden
answer workbook, compared at a recorded answer position. Subset: instances whose answer
position canonicalizes against the golden workbook (the raw strings carry stray quotes /
comma-bearing sheet names / whole-column ranges — parsed and frozen into each task's
gold.json at build time), whose golden answer cells all carry cached values readable by
openpyxl without recalculation, and whose answer range is ≤50k cells; each gold-checked
(golden must self-score solved=1.0, the untouched init must not — the share of answer cells
it already has right is recorded per task as `floor`, a covariate for the deal). Instances recorded in
skill-building/task-blocklist.json (gold-check failures, upstream `exclude` annotations,
LLM spec-audit flags, manual autopsies — each entry carries its reason) are excluded from
the pool before splitting.

Selection is deterministic: split 1:1:3 train:val:test ({counts}) via
suitegen.split_hashed_trainval — the test window is a sha256 shuffle of the dataset id,
cut exactly as split_hashed cuts it, so test membership is fixed independent of the
train/val boundary; the train+val remainder is dealt round-robin 1:1 in
((instruction_type, floor), salted sha256) order, so train and val carry matched
manipulation-type mixes and no-op-floor profiles. Medium picks 20/20/60 evenly from the
covariate-ordered windows; lite (6/6/18) picks evenly FROM medium — a nested, stratified
subset. Iterate on lite, report on medium. Contamination note: the underlying forum data
has been public since mid-2024 (the verified repack since Dec 2025), before/around
candidate subject-model cutoffs, so absolute scores may be memorization-inflated; the
loop's metric is the skill-vs-baseline delta on identical tasks. Intended worker tier:
UNMEASURED — gauge headroom on ssb-train-lite with the intended subject model before
launching a run.

The grader (run-eval.py) reads gold.json's canonical (sheet, range) segments and compares
the delivered output/output.xlsx to golden.xlsx cell-by-cell with openpyxl
data_only=True (cached values, no recalculation), mirroring the official SpreadsheetBench
normalization (numbers rounded to 2 dp, datetimes to Excel serial, ""/None equivalent,
strict type check): `cell_accuracy` = max(0, (cells fixed - already-right cells broken) /
cells whose golden value differs from the input's) — continuous partial credit in which
handing back the input scores 0; `solved` = 1.0 iff every answer cell matches. A missing
sheet fails its segment; a missing/corrupt deliverable scores 0 on both; an unreadable answer
key or input makes the grader exit with code 3 instead (infrastructure, not a zero).

This prose is human-only — it is never sent to the model. The per-task build instruction
lives in tasks.jsonl; the capability lives in the skill under evaluation.
"""

CELL_RANGE_RE = re.compile(r"^\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?$")
COL_RANGE_RE = re.compile(r"^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}$")
ROW_RANGE_RE = re.compile(r"^\$?\d+:\$?\d+$")


def load_grader():
    spec = importlib.util.spec_from_file_location("ssb_grader", GRADER_SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _split_quote_aware(s):
    """Split on commas that are outside single-quoted runs (sheet names may hold commas)."""
    parts, cur, inq = [], "", False
    for ch in s:
        if ch == "'":
            inq = not inq
            cur += ch
        elif ch == "," and not inq:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    return [p.strip() for p in parts if p.strip()]


def canonical_segments(r, wb_gold):
    """Parse answer_position (+ answer_sheet) into [{sheet, range, bounds}] against the
    golden workbook. Raises ValueError with a reason on anything unresolvable."""
    from openpyxl.utils import range_boundaries

    sheetnames = wb_gold.sheetnames

    def resolve_sheet(name):
        for cand in (name, name.strip().strip("'"), name.replace("'", "").strip()):
            if cand in sheetnames:
                return cand
        raise ValueError(f"sheet {name!r} not in golden workbook")

    def default_sheets():
        raw = str(r.get("answer_sheet") or "").strip()
        if not raw:
            return [sheetnames[0]]
        for split in (_split_quote_aware(raw), [p.strip() for p in raw.split(",") if p.strip()]):
            try:
                return [resolve_sheet(p) for p in split]
            except ValueError:
                continue
        return [resolve_sheet(raw)]

    segments = []
    for seg in _split_quote_aware(str(r["answer_position"]).strip()):
        bare = seg.replace("'", "").strip()
        if "!" in bare:
            sheet_part, rng = bare.rsplit("!", 1)
            sheets = [resolve_sheet(sheet_part)]
        else:
            sheets = default_sheets()
            rng = bare
        rng = rng.replace("$", "").strip().upper()
        for sheet in sheets:
            ws = wb_gold[sheet]
            if CELL_RANGE_RE.match(rng):
                min_col, min_row, max_col, max_row = range_boundaries(rng)
            elif COL_RANGE_RE.match(rng):
                min_col, _, max_col, _ = range_boundaries(rng)
                min_row, max_row = 1, max(ws.max_row, 1)
            elif ROW_RANGE_RE.match(rng):
                _, min_row, _, max_row = range_boundaries(rng)
                min_col, max_col = 1, max(ws.max_column, 1)
            else:
                raise ValueError(f"unparseable range {rng!r}")
            if min_row > max_row or min_col > max_col:
                raise ValueError(f"inverted range {rng!r}")
            segments.append({"sheet": sheet, "range": rng,
                             "bounds": [min_col, min_row, max_col, max_row]})
    if not segments:
        raise ValueError("empty answer position")
    return segments


def case_files(r):
    """(init_path, golden_path) for the instance's single verified test case."""
    folder = os.path.join(DATA, r["spreadsheet_path"].replace("/", os.sep))
    files = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
    inits = [f for f in files if f.endswith("_init.xlsx")]
    goldens = [f for f in files if f.endswith("_golden.xlsx")]
    if len(inits) != 1 or len(goldens) != 1:
        raise ValueError(f"expected 1 init + 1 golden xlsx, found {len(inits)}+{len(goldens)}")
    return os.path.join(folder, inits[0]), os.path.join(folder, goldens[0])


def load_pool():
    with open(os.path.join(DATA, "dataset.json"), encoding="utf-8") as f:
        data = json.load(f)
    pool = [dict(r, id=str(r["id"])) for r in data]
    assert len({r["id"] for r in pool}) == len(pool), "duplicate dataset ids"
    pool.sort(key=lambda r: r["id"])
    print(f"pool: {len(pool)} instances "
          f"({sum(1 for r in pool if r['instruction_type'].startswith('Cell'))} cell-level, "
          f"{sum(1 for r in pool if r['instruction_type'].startswith('Sheet'))} sheet-level)")
    return pool


def uncached_cells(wb_values, wb_formulas, segments):
    """Answer cells whose golden value is None but whose cell holds a formula — ungradeable
    without recalculation."""
    n = 0
    for seg in segments:
        wsv, wsf = wb_values[seg["sheet"]], wb_formulas[seg["sheet"]]
        min_col, min_row, max_col, max_row = seg["bounds"]
        for row in range(min_row, max_row + 1):
            for col in range(min_col, max_col + 1):
                if wsv.cell(row=row, column=col).value is not None:
                    continue
                fv = wsf.cell(row=row, column=col).value
                if fv is not None and (
                        (isinstance(fv, str) and fv.startswith("=")) or
                        type(fv).__name__ == "ArrayFormula"):
                    n += 1
    return n


def verify_pool(pool, grader, skill_dir):
    """Canonicalize, require cached golden values, gold-check, measure the no-op floor.
    Drop anything else and record it in the task blocklist so future builds exclude it."""
    import openpyxl

    kept, dropped = [], []
    for r in pool:
        rid = r["id"]
        if r.get("exclude"):
            dropped.append((rid, f"upstream exclude: {r['exclude']}"))
            continue
        try:
            init_path, golden_path = case_files(r)
            wb_values = openpyxl.load_workbook(golden_path, data_only=True)
            wb_formulas = openpyxl.load_workbook(golden_path, data_only=False)
            segments = canonical_segments(r, wb_values)
            wb_init = openpyxl.load_workbook(init_path, data_only=True)
        except Exception as e:
            dropped.append((rid, f"cannot canonicalize: {e}"))
            continue
        ncells = sum((s["bounds"][3] - s["bounds"][1] + 1) * (s["bounds"][2] - s["bounds"][0] + 1)
                     for s in segments)
        if ncells > MAX_CELLS:
            dropped.append((rid, f"answer range too large: {ncells} cells > {MAX_CELLS}"))
            continue
        bad = uncached_cells(wb_values, wb_formulas, segments)
        if bad:
            dropped.append((rid, f"golden has {bad}/{ncells} uncached formula cells"))
            continue
        gold, g_detail = grader.count_cells(wb_values, wb_init, wb_values, segments)
        if gold["matched"] != gold["total"]:
            dropped.append((rid, f"golden not self-consistent: {g_detail}"))
            continue
        noop, _ = grader.count_cells(wb_values, wb_init, wb_init, segments)
        if noop["matched"] == noop["total"]:
            dropped.append((rid, "untouched init already passes — cannot discriminate"))
            continue
        r["_segments"] = segments
        r["_ncells"] = ncells
        r["_floor"] = round(noop["matched"] / noop["total"], 3)
        kept.append(r)
    for rid, why in dropped:
        print(f"  DROP id {rid}: {why}")
    print(f"verify: {len(kept)} kept, {len(dropped)} dropped")
    if dropped:
        n = suitegen.record_faulty(skill_dir, "spreadsheetbench", [
            {"id": rid,
             "source": "manual" if why.startswith("upstream exclude") else "gold-check",
             "reason": why} for rid, why in dropped])
        print(f"blocklist: {n} new entries recorded")
    return kept


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def task_files(r):
    """Text fixtures. gold.json embeds the binaries' sha256, so suitegen.task_sha over
    these covers the spreadsheets too."""
    init_path, golden_path = case_files(r)
    position_lines = ["The result must appear at:"] + [
        f"  sheet {seg['sheet']!r}, range {seg['range']}" for seg in r["_segments"]]
    model_files = {
        "instruction.txt": r["instruction"].strip() + "\n",
        "answer_position.txt": "\n".join(position_lines) + "\n",
    }
    grader_files = {"gold.json": {
        "segments": r["_segments"],
        "input_sha256": sha256_file(init_path),
        "golden_sha256": sha256_file(golden_path),
    }}
    return model_files, grader_files


def render_preview(r):
    """Grader-side text rendering of the workbooks for the LLM spec audit (audit-tasks.mjs
    can't put binary xlsx in a judge prompt). Never listed as a task input; the grader
    ignores it; excluded from task_sha (its content is derived from the hashed binaries)."""
    import openpyxl
    init_path, golden_path = case_files(r)
    wbi = openpyxl.load_workbook(init_path, data_only=True)
    wbg = openpyxl.load_workbook(golden_path, data_only=True)

    def grid(ws, bounds, cap_rows=40, cap_cols=20):
        min_c, min_r, max_c, max_r = bounds
        out = []
        for row in range(min_r, min(max_r, min_r + cap_rows - 1) + 1):
            vals = [ws.cell(row=row, column=c).value
                    for c in range(min_c, min(max_c, min_c + cap_cols - 1) + 1)]
            out.append("  r%d: %s" % (row, " | ".join(
                "" if v is None else str(v)[:40] for v in vals)))
        if max_r - min_r + 1 > cap_rows:
            out.append("  … %d more rows" % (max_r - min_r + 1 - cap_rows))
        if max_c - min_c + 1 > cap_cols:
            out.append("  … %d more columns" % (max_c - min_c + 1 - cap_cols))
        return out

    lines = ["Text preview for the spec audit (grader-side only; the solver gets the real "
             "input.xlsx, and golden.xlsx stays hidden).", "",
             "Input workbook sheets: " + ", ".join(repr(s) for s in wbi.sheetnames),
             "Golden workbook sheets: " + ", ".join(repr(s) for s in wbg.sheetnames)]
    shown = set()
    for seg in r["_segments"]:
        if seg["sheet"] not in shown:
            shown.add(seg["sheet"])
            lines.append("")
            lines.append(f"— input sheet {seg['sheet']!r} (context, capped):")
            if seg["sheet"] in wbi.sheetnames:
                wsi = wbi[seg["sheet"]]
                lines += grid(wsi, [1, 1, max(wsi.max_column, 1), max(wsi.max_row, 1)])
            else:
                lines.append("  (sheet absent from the input workbook)")
        lines.append(f"— golden values at {seg['sheet']!r}!{seg['range']}:")
        lines += grid(wbg[seg["sheet"]], seg["bounds"])
    return "\n".join(lines) + "\n"


def prepare(r):
    """Recompute segments for a manifest-mode rebuild (deterministic from raw data;
    check_manifest_entry then verifies gold.json's content hash)."""
    if "_segments" not in r:
        import openpyxl
        _, golden_path = case_files(r)
        wb = openpyxl.load_workbook(golden_path, data_only=True)
        r["_segments"] = canonical_segments(r, wb)
    return r


def compute_plan(grader, skill_dir):
    """The SELECTION: blocklist-filter, gold-verify, split, tier. Runs only on --redeal or
    a first build; ordinary rebuilds reproduce the committed manifest instead."""
    pool = suitegen.apply_blocklist(load_pool(), lambda r: r["id"], suitegen.load_blocklist(skill_dir))
    pool = verify_pool(pool, grader, skill_dir)
    windows = dict(zip(["train", "val", "test"], suitegen.split_hashed_trainval(
        pool, id_of=lambda r: r["id"], ratio=RATIO,
        key=lambda r: (r["instruction_type"], r["_floor"]))))
    print("splits: " + ", ".join(f"{s}={len(windows[s])}" for s in ["train", "val", "test"]))
    plan = {}
    for split in ["train", "val", "test"]:
        medium = suitegen.pick_evenly(windows[split], min(MEDIUM[split], len(windows[split])))
        plan[f"ssb-{split}-medium"] = medium
        plan[f"ssb-{split}-lite"] = suitegen.pick_evenly(medium, LITE[split])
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
        rows = []
        for e in entries:
            r = prepare(dict(by_id[e["id"]]))
            r["_floor"] = e["floor"]  # the recorded deal covariate
            rows.append(r)
        plan[suite] = rows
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

    counts = ", ".join(f"{s}={len(plan[f'ssb-{s}-medium'])}" for s in ["train", "val", "test"])
    record = {}
    for split, split_fm in [("train", "train"), ("val", "val"), ("test", "test")]:
        for size in ["medium", "lite"]:
            suite = f"ssb-{split}-{size}"
            sdir = os.path.join(EVAL, suite)
            w = suitegen.SuiteWriter(sdir)
            record[suite] = []
            for i, r in enumerate(plan[suite], 1):
                model_files, grader_files = task_files(r)
                sha = suitegen.task_sha(model_files, grader_files)
                if manifest is not None:
                    suitegen.check_manifest_entry(suite, f"t{i}", manifest["suites"][suite][i - 1], sha)
                record[suite].append({"id": r["id"], "sha": sha, "floor": r["_floor"],
                                      "instruction_type": r["instruction_type"]})
                w.add_task(
                    f"t{i}", PROMPT.format(tid=f"t{i}"),
                    model_files=model_files,
                    grader_files=grader_files,
                    required=["output.xlsx"],
                    meta={"source_id": r["id"], "instruction_type": r["instruction_type"],
                          "answer_position_raw": r["answer_position"],
                          "answer_cells": sum(
                              (s["bounds"][3] - s["bounds"][1] + 1) * (s["bounds"][2] - s["bounds"][0] + 1)
                              for s in r["_segments"]),
                          "floor": r["_floor"]},
                )
                # binaries: model-visible input.xlsx + hidden golden.xlsx, copied verbatim
                # (SuiteWriter handles text only); input.xlsx joins the task's inputs.
                init_path, golden_path = case_files(r)
                fdir = os.path.join(w.fixtures, f"t{i}")
                shutil.copyfile(init_path, os.path.join(fdir, "input.xlsx"))
                shutil.copyfile(golden_path, os.path.join(fdir, "golden.xlsx"))
                with open(os.path.join(fdir, "audit_preview.txt"), "w",
                          encoding="utf-8", newline="\n") as f:
                    f.write(render_preview(r))
                w.rows[-1]["inputs"].append("input.xlsx")
            w.finish()
            shutil.copyfile(GRADER_SRC, os.path.join(sdir, "run-eval.py"))
            with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
                f.write(SUITE_MD.format(suite=suite, split_fm=split_fm, split_u=split.upper(),
                                        size_u=size.upper(), counts=counts))
    if manifest is None:
        suitegen.write_manifest(skill_dir, "spreadsheetbench", record)


if __name__ == "__main__":
    main()
