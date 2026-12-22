#!/usr/bin/env python3
"""run-eval.py <task-id> <cell-dir> <result-path>: run output/part.py, score voxel IoU to the reference.

Tests: `iou` (0-1) and `match` (IoU >= 0.9). Also writes grader-report.txt into the cell, which
becomes mutation evidence for train tasks.
"""
import json, os, sys, tempfile

SB = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "skill-building"))
ENV = os.environ.get("BENCHCAD_ENV") or os.path.expanduser("~/.cache/cad-env")
if os.path.realpath(sys.prefix) != os.path.realpath(ENV):
    py = os.path.join(ENV, "bin", "python")
    os.execv(py, [py, os.path.abspath(__file__), *sys.argv[1:]])
sys.path.insert(0, os.path.join(SB, "data", "BenchCAD"))
from pathlib import Path  # noqa: E402
from benchcad_core.scoring.exec_cq import execute_cq_to_step  # noqa: E402
from benchcad_core.scoring.iou import _load_normalized_mesh, iou_step_vs_step  # noqa: E402


def shape(step):
    m = _load_normalized_mesh(step)
    return "x/y/z extents " + "/".join(f"{e:.2f}" for e in m.extents) + f", volume {abs(m.volume):.3f} of the unit cube"


def main():
    tid, cell, out = sys.argv[1:4]
    ref = Path("fixtures", tid, "reference.step").resolve()
    prog = Path(cell, "output", "part.py")
    iou, note = 0.0, ""
    if not prog.is_file():
        note = "no output/part.py was written"
    else:
        with tempfile.TemporaryDirectory() as d:
            step = Path(d, "part.step")
            try:
                execute_cq_to_step(prog.read_text(encoding="utf-8", errors="replace"), step, timeout=180)
                iou = iou_step_vs_step(step, ref)
                note = f"IoU {iou:.3f}; built {shape(step)}; reference {shape(ref)}"
            except Exception as e:
                note = f"program failed: {e}"
    code = Path("fixtures", tid, "reference.py").read_text(encoding="utf-8")
    meta = json.loads(Path("fixtures", tid, "meta.json").read_text())
    Path(cell, "grader-report.txt").write_text(f"{note}\nThe part was a {meta['family']} ({meta['difficulty']}). Reference program:\n{code}", encoding="utf-8")
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"schemaVersion": 1, "tests": [
            {"name": "iou", "score": max(0.0, min(1.0, iou)), "detail": note},
            {"name": "match", "score": 1.0 if iou >= 0.9 else 0.0}]}, f)


if __name__ == "__main__":
    main()
