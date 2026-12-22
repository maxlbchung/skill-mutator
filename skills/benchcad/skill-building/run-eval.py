#!/usr/bin/env python3
"""run-eval.py <task-id> <cell-dir> <result-path>: run output/part.py, score voxel IoU to the reference.

Tests: `iou` (0-1) and `match` (IoU >= 0.9). Also writes grader-report.txt into the cell, which
becomes mutation evidence for train tasks.
"""
import fcntl, json, os, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SB = HERE if os.path.basename(HERE) == "skill-building" else os.path.normpath(os.path.join(HERE, "..", "..", "skill-building"))
ENV = os.environ.get("BENCHCAD_ENV") or os.path.expanduser("~/.cache/cad-env")
if os.path.realpath(sys.prefix) != os.path.realpath(ENV) or not os.environ.get("BENCHCAD_UNCAPPED"):
    os.environ["BENCHCAD_UNCAPPED"] = "1"  # the env caps agents' memory; see build-suites.py
    py = os.path.join(ENV, "bin", "python")
    os.execv(py, [py, os.path.abspath(__file__), *sys.argv[1:]])
sys.path.insert(0, os.path.join(SB, "data", "BenchCAD"))
import numpy as np  # noqa: E402
from pathlib import Path  # noqa: E402
from benchcad_core.scoring.exec_cq import execute_cq_to_step  # noqa: E402
from benchcad_core.scoring.iou import _load_normalized_mesh, _vox_dense  # noqa: E402


def shape(m):
    return "x/y/z extents " + "/".join(f"{e:.2f}" for e in m.extents) + f", volume {abs(m.volume):.3f} of the unit cube"


def voxels(m, res=64):
    """The grid upstream's iou_step_vs_step compares. Upstream returns IoU 0.0 on any error, including
    running out of memory; here an error is raised, so a grader fault can't pass for a wrong part."""
    return _vox_dense(m.voxelized(pitch=1.0 / res).fill(), res + 4)


def main():
    if sys.argv[1] == "--voxelize":
        return np.savez_compressed(sys.argv[3], v=voxels(_load_normalized_mesh(Path(sys.argv[2]))))
    tid, cell, out = sys.argv[1:4]
    ref = Path("fixtures", tid, "reference.step").resolve()
    prog = Path(cell, "output", "part.py")
    score, note = 0.0, ""
    if not prog.is_file():
        note = "no output/part.py was written"
    else:
        with tempfile.TemporaryDirectory() as d:
            step = Path(d, "part.step")
            part = None
            try:
                execute_cq_to_step(prog.read_text(encoding="utf-8", errors="replace"), step, timeout=180)
                part = _load_normalized_mesh(step)
            except MemoryError:
                raise
            except Exception as e:
                note = f"program failed: {e}"
            if part is not None:
                target = _load_normalized_mesh(ref)
                with open(os.path.join(tempfile.gettempdir(), "benchcad-grade.lock"), "w") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)  # one memory-hungry comparison at a time
                    a, b = voxels(part), np.load(ref.with_suffix(".npz"))["v"]
                score = float((a & b).sum() / (a | b).sum())
                note = f"IoU {score:.3f}; built {shape(part)}; reference {shape(target)}"
    code = Path("fixtures", tid, "reference.py").read_text(encoding="utf-8")
    meta = json.loads(Path("fixtures", tid, "meta.json").read_text())
    Path(cell, "grader-report.txt").write_text(f"{note}\nThe part was a {meta['family']} ({meta['difficulty']}). Reference program:\n{code}", encoding="utf-8")
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": 1, "tests": [
            {"name": "iou", "score": score, "detail": note},
            {"name": "match", "score": 1.0 if score >= 0.9 else 0.0}]}, f)


if __name__ == "__main__":
    main()
