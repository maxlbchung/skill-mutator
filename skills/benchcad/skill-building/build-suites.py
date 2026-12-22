#!/usr/bin/env python3
"""Build cad-{train,val,test}-xl from BenchCAD v1 Vision2Code (code MIT, data CC BY 4.0).

  python build-suites.py --fetch    clone the pinned repo, make the CAD env, download data
  python build-suites.py            rebuild from suite-manifest.json
  python build-suites.py --redeal   recompute the selection

Task: rendered views of a part -> a CadQuery program, with a Python sandbox to build, render and
compare (upstream's "agentic" setting).
On a machine without a display, VTK needs a software renderer: apt-get install libosmesa6 libegl1 Pool: 4 of the 18 code_gen shards (4,000 parts).
Splits are disjoint by part FAMILY (106 families), so a skill can't score by learning recipes for
the tested part types. One replicate is meant per task, hence many tasks.

The CAD env lives outside the repo because agents need it while the repo is hidden from them
(agents/isolated-claude.sh). Override its location with BENCHCAD_ENV.
"""
import json, os, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.dirname(HERE)
DATA = os.path.join(HERE, "data")
REPO, HF = os.path.join(DATA, "BenchCAD"), os.path.join(DATA, "hf")
ENV = os.environ.get("BENCHCAD_ENV") or os.path.expanduser("~/.cache/cad-env")
PY = os.path.join(ENV, "bin", "python")
URL, COMMIT = "https://github.com/BenchCAD/BenchCAD-main", "83883c84424389e3f83bdb6c422286335f813088"
HF_URL = "https://huggingface.co/datasets/BenchCAD/BenchCAD/resolve/5919f578ab09ec283603a082fab07c7639ab56eb/code_gen/data/code_gen-000{:02d}-of-00018.parquet"
SHARDS = (0, 5, 10, 15)
SIZES = {"train": 40, "val": 40, "test": 80}
sys.path.insert(0, os.path.join(SKILL, "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
sys.path.insert(0, REPO)

# Agents write parameter searches; one took 11 GB and starved the machine. Every Python started from
# the CAD env gets one math thread and about the memory upstream's container allows. (A .pth file
# runs lines that start with "import" at interpreter start-up.) The grader opts out with
# BENCHCAD_UNCAPPED: voxelizing long thin triangles needs more than 3 GB.
LIMITS = ("import os, resource; os.environ.update(OMP_NUM_THREADS='1', OPENBLAS_NUM_THREADS='1', "
          "MKL_NUM_THREADS='1'); os.environ.get('BENCHCAD_UNCAPPED') or "
          "resource.setrlimit(resource.RLIMIT_AS, (3 << 30, 3 << 30))\n")

PROMPT = """You are an expert CAD engineer. Given a 2x2 composite of 4 diagonal views of a mechanical part, write a CadQuery Python program that reproduces the geometry.

Views (cameras at, all looking at part center [0.5, 0.5, 0.5]):
- Top-left:     [-1, -1, -1]
- Top-right:    [ 1,  1,  1]
- Bottom-left:  [ 1, -1,  1]
- Bottom-right: [-1,  1, -1]

Renders are normalized: bbox centered at [0.5, 0.5, 0.5], longest side maps to [0,1]. Match orientation exactly - world XYZ in your code must match world XYZ in the renders. Absolute size does not matter, proportions do.

The current directory has:

    target.png                 524x524, the composite to reproduce
    view_0.png .. view_3.png   its four quadrants, in reading order
    tools.py                   export(result, path) -> STEP
                               render(step, png)    -> 524x524 composite, drawn exactly like target.png
                               views(png)           -> four quadrants
                               crop(png, box)       -> region
    ./cadpy script.py          Python with cadquery, numpy, scipy and PIL

Work only from these files; do not use the internet. You have about 45 tool-using turns, one CPU core and 3 GB of memory.

The program must start with `import cadquery as cq` and leave the final solid in `result`. It is run on its own and scored by the volume overlap (voxel IoU) between its solid and the real part. No program, or one that fails to run, scores 0."""

SUITE_MD = """---
name: {suite}
split: "{split}"
runner: ["python", "run-eval.py"]
---

# {suite} - CAD programs from rendered views ({split} split)

BenchCAD v1 Vision2Code with a sandbox. `iou` is upstream's voxel IoU against the reference
solid; `match` is 1 when IoU >= 0.9. Part families are disjoint between splits. Not comparable
with BenchCAD 2.x numbers.

Agents with a shell can read the disk, so run with SKILL_EVAL_CLAUDE_BIN=agents/isolated-claude.sh.
"""


def fetch():
    if not os.path.isdir(REPO):
        subprocess.run(["git", "clone", "-q", URL, REPO], check=True)
    subprocess.run(["git", "-C", REPO, "checkout", "-q", COMMIT], check=True)
    subprocess.run(["uv", "sync", "-q", "--no-dev"], cwd=REPO, check=True,
                   env={**os.environ, "UV_PROJECT_ENVIRONMENT": ENV})
    site = subprocess.run([PY, "-c", "import sysconfig;print(sysconfig.get_path('purelib'))"],
                          check=True, capture_output=True, text=True).stdout.strip()
    with open(os.path.join(site, "cad_limits.pth"), "w") as f:
        f.write(LIMITS)
    os.makedirs(HF, exist_ok=True)
    for s in SHARDS:
        out = os.path.join(HF, f"code_gen-000{s:02d}.parquet")
        if not os.path.exists(out):
            subprocess.run(["curl", "-fsSL", "-o", out, HF_URL.format(s)], check=True)


def build_one(row):
    """Reference program -> STEP + target render. None if it fails or takes over 60 s."""
    from benchcad_core.scoring.exec_cq import execute_cq_to_step
    from pathlib import Path
    d = Path(DATA) / "gt"
    step = d / f"{row['stem']}.step"
    if not step.exists():
        try:
            execute_cq_to_step(row["code"], step, timeout=60)
        except Exception as e:
            print("  drop", row["stem"], str(e)[:100])
            return None
    # A process per render: VTK is not thread-safe.
    if not step.with_suffix(".png").exists():
        p = subprocess.run([PY, "-c", "import sys;sys.path.insert(0,sys.argv[1]);from pathlib import Path;"
                        "from benchcad_core.scoring.views import composite_for_step as c;c(Path(sys.argv[2]))",
                        REPO, str(step)], capture_output=True, text=True,
                       env={**os.environ, "VTK_DEFAULT_OPENGL_WINDOW": "vtkOSOpenGLRenderWindow"})
        if p.returncode:
            print("  drop", row["stem"], p.stderr.strip()[-100:])
            return None
    if not step.with_suffix(".npz").exists():  # the reference's voxels, so grading needn't redo them
        p = subprocess.run([PY, os.path.join(HERE, "run-eval.py"), "--voxelize", str(step), str(step.with_suffix(".npz"))],
                           capture_output=True, text=True)
        if p.returncode:
            print("  drop", row["stem"], p.stderr.strip()[-100:])
            return None
    return step


def main():
    if "--fetch" in sys.argv:
        fetch()
    if os.path.realpath(sys.prefix) != os.path.realpath(ENV):
        os.environ["BENCHCAD_UNCAPPED"] = "1"
        os.execv(PY, [PY, os.path.abspath(__file__), *[a for a in sys.argv[1:] if a != "--fetch"]])
    import pandas as pd
    import suitegen
    from PIL import Image
    from benchcad_core.sandbox import TOOLS_PY
    from benchcad_core.scoring.exec_cq import _OCP_HASHCODE_FIX

    df = pd.concat([pd.read_parquet(os.path.join(HF, f"code_gen-000{s:02d}.parquet"),
                    columns=["stem", "family", "difficulty", "code"]) for s in SHARDS])
    rows = {r["stem"]: r for r in df.to_dict("records")}
    manifest = None if "--redeal" in sys.argv else suitegen.load_manifest(SKILL)
    if manifest:
        plan = {s: [rows[e["id"]] for e in es] for s, es in manifest["suites"].items()}
        with ThreadPoolExecutor(2) as ex:
            list(ex.map(build_one, [r for rs in plan.values() for r in rs]))
    else:
        fams = {}
        for r in suitegen.shuffle_hashed(sorted(rows.values(), key=lambda r: r["stem"]), lambda r: r["stem"]):
            fams.setdefault(r["family"], []).append(r)
        hard = {f: sum({"easy": 0, "medium": 1, "hard": 2}[r["difficulty"]] for r in v) / len(v) for f, v in fams.items()}
        wins = suitegen.split_hashed_trainval(sorted(fams), id_of=lambda f: f, key=lambda f: round(hard[f], 1))
        plan = {}
        for split, win in zip(("train", "val", "test"), wins):
            picks, k = [], 0
            while len(picks) < SIZES[split]:  # round-robin over families; skip parts that don't build
                cand = [fams[f][k] for f in win if k < len(fams[f])]
                with ThreadPoolExecutor(3) as ex:
                    ok = list(ex.map(build_one, cand[:SIZES[split] - len(picks)]))
                picks += [r for r, s in zip(cand, ok) if s]
                k += 1
            plan[f"cad-{split}-xl"] = picks

    render_py = open(os.path.join(REPO, "benchcad_core", "scoring", "views.py")).read()
    tools_py = TOOLS_PY.replace("TARGET_WIDTH", "524").replace("GT_SCALE", "0.55")
    cadpy = ("#!/bin/sh\n# Python with cadquery\nexport PYTHONPATH=\"$PWD\"\nexport VTK_DEFAULT_OPENGL_WINDOW=vtkOSOpenGLRenderWindow\nexec " + PY + " -c '\nimport sys, runpy\n"
             "exec(open(\"_compat.py\").read())\nsys.argv = sys.argv[1:]\nrunpy.run_path(sys.argv[0], run_name=\"__main__\")\n' \"$@\"\n")
    record = {}
    for suite, items in plan.items():
        split = suite.split("-")[1]
        sdir = os.path.join(SKILL, "eval", suite)
        w = suitegen.SuiteWriter(sdir)
        record[suite] = []
        for n, r in enumerate(items, 1):
            step = build_one(r)
            assert step, r["stem"]
            text = {"tools.py": tools_py, "_render.py": render_py, "_compat.py": _OCP_HASHCODE_FIX, "cadpy": cadpy}
            sha = suitegen.task_sha({"prompt": PROMPT, "tools.py": tools_py}, {"code": r["code"]})
            if manifest:
                suitegen.check_manifest_entry(suite, f"t{n}", manifest["suites"][suite][n - 1], sha)
            record[suite].append({"id": r["stem"], "sha": sha})
            w.add_task(f"t{n}", PROMPT, text, {"reference.py": r["code"]}, ["part.py"],
                       meta={"id": r["stem"], "family": r["family"], "difficulty": r["difficulty"]})
            fdir = os.path.join(sdir, "fixtures", f"t{n}")
            os.chmod(os.path.join(fdir, "cadpy"), 0o755)
            shutil.copyfile(step, os.path.join(fdir, "reference.step"))
            shutil.copyfile(step.with_suffix(".npz"), os.path.join(fdir, "reference.npz"))
            im = Image.open(step.with_suffix(".png"))
            im.save(os.path.join(fdir, "target.png"))
            W, H = im.size
            for i, b in enumerate([(0, 0, W // 2, H // 2), (W // 2, 0, W, H // 2), (0, H // 2, W // 2, H), (W // 2, H // 2, W, H)]):
                im.crop(b).save(os.path.join(fdir, f"view_{i}.png"))
            w.rows[-1]["inputs"] += ["target.png", *(f"view_{i}.png" for i in range(4))]
        w.finish()
        shutil.copyfile(os.path.join(HERE, "run-eval.py"), os.path.join(sdir, "run-eval.py"))
        with open(os.path.join(sdir, "suite.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(SUITE_MD.format(suite=suite, split=split))
    if not manifest:
        suitegen.write_manifest(SKILL, "benchcad", record)


if __name__ == "__main__":
    main()
