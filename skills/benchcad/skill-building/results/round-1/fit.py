"""Compare a parametric CadQuery part with a target image, find its orientation,
or fit its dimensions, using ALL pixels (faces, bores and edges, not just outline).

usage: fit.py check  PART DRAW TARGET            error + side-by-side sheet
       fit.py orient PART DRAW TARGET            rank the 24 axis-aligned rotations
       fit.py fit    PART DRAW TARGET [SECONDS]  tune the floats in P, rewrite PART

PART   .py file leaving the solid in `result`; `fit` also needs a dict `P` of
       dimensions and a function `build(P)` that returns the solid.
DRAW   .py file defining draw(result, png_path), which renders like the target.
TARGET image to match.
"""
import ast
import os
import sys
import tempfile
import time

import numpy as np
from PIL import Image, ImageFilter

TMP = tempfile.mkdtemp(prefix="fit_")
AXES = {"X": (1, 0, 0), "Y": (0, 1, 0), "Z": (0, 0, 1)}


def run_file(path):
    ns = {"__name__": "loaded", "__file__": path}
    with open(path) as fh:
        exec(compile(fh.read(), path, "exec"), ns)
    return ns


def pixels(img, blur):
    if blur:
        img = img.filter(ImageFilter.GaussianBlur(blur))
    return np.asarray(img, dtype=np.float32)


class Scorer:
    def __init__(self, draw, target):
        self.draw = draw
        self.target = Image.open(target).convert("RGB")
        raw = pixels(self.target, 0)
        self.area = max(1, int((raw.min(axis=2) < 240).sum()))
        self.blurred = {}
        self.png = os.path.join(TMP, "candidate.png")

    def render(self, solid):
        if os.path.exists(self.png):
            os.remove(self.png)
        # CAD exporters print to the C-level stdout: silence it while drawing
        sys.stdout.flush()
        saved, null = os.dup(1), os.open(os.devnull, os.O_WRONLY)
        os.dup2(null, 1)
        try:
            self.draw(solid, self.png)
        finally:
            sys.stdout.flush()
            os.dup2(saved, 1)
            os.close(saved)
            os.close(null)
        img = Image.open(self.png).convert("RGB")
        return img if img.size == self.target.size else img.resize(self.target.size)

    def diff(self, img, blur):
        if blur not in self.blurred:
            self.blurred[blur] = pixels(self.target, blur)
        return np.abs(pixels(img, blur) - self.blurred[blur])

    def error(self, img, blur=1):
        return float(self.diff(img, blur).sum()) / (3 * 2.55 * self.area)


def sheet(scorer, img):
    w, h = scorer.target.size
    out = Image.new("RGB", (3 * w, h), "white")
    out.paste(scorer.target, (0, 0))
    out.paste(img, (w, 0))
    d = 255 - np.clip(scorer.diff(img, 0), 0, 255).astype(np.uint8)
    out.paste(Image.fromarray(d), (2 * w, 0))
    path = os.path.join(TMP, "sheet.png")
    out.save(path)
    print("sheet (target | candidate | difference):", path)


def report(scorer, solid):
    box = solid.val().BoundingBox()
    size = [box.xmax - box.xmin, box.ymax - box.ymin, box.zmax - box.zmin]
    print("extents x/y/z, longest = 1:", [round(s / max(size), 3) for s in size])
    start = time.time()
    img = scorer.render(solid)
    print("error %.2f   (%.1f s per render)" % (scorer.error(img), time.time() - start))
    sheet(scorer, img)


def orient(scorer, solid):
    tilts = [("X", 0), ("X", 90), ("X", 180), ("X", 270), ("Y", 90), ("Y", 270)]
    ranked = []
    for axis, tilt in tilts:
        for spin in (0, 90, 180, 270):
            s = solid.rotate((0, 0, 0), AXES["Z"], spin)
            s = s.rotate((0, 0, 0), AXES[axis], tilt)
            ranked.append((scorer.error(scorer.render(s), 2), spin, axis, tilt))
    ranked.sort()
    for e, spin, axis, tilt in ranked[:4]:
        print("error %.2f: result.rotate((0,0,0),(0,0,1),%d).rotate((0,0,0),%s,%d)"
              % (e, spin, str(AXES[axis]).replace(" ", ""), tilt))


def save_params(path, params):
    with open(path) as fh:
        src = fh.read()
    lines = src.splitlines()
    for node in ast.parse(src).body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "P":
            text = ", ".join("%r: %s" % (k, repr(float("%.4g" % v)) if isinstance(v, float) else repr(v))
                             for k, v in params.items())
            lines[node.lineno - 1:node.end_lineno] = ["P = {" + text + "}"]
            with open(path, "w") as fh:
                fh.write("\n".join(lines) + "\n")
            return
    print("no top-level `P = ...` found; copy the values by hand")


def fit(scorer, path, ns, seconds):
    build, best = ns["build"], dict(ns["P"])
    names = [k for k, v in best.items() if isinstance(v, float)]
    if not names:
        sys.exit("P has no float values to tune (write 1.0, not 1)")
    start, count = time.time(), 0

    def score(params, blur):
        nonlocal count
        count += 1
        try:
            return scorer.error(scorer.render(build(params)), blur)
        except Exception:
            return float("inf")

    first = scorer.error(scorer.render(build(best)), 1)
    # coarse stage: heavy blur, big steps; fine stage: sharp image, small steps
    for blur, frac, until in ((4, 0.12, 0.4), (1, 0.04, 1.0)):
        limit = start + seconds * until
        err = score(best, blur)
        step = {k: frac * abs(best[k]) or 0.02 for k in names}
        floor = {k: 0.04 * step[k] for k in names}
        while time.time() < limit and any(step[k] > floor[k] for k in names):
            before = dict(best)
            for k in names:
                if time.time() > limit:
                    break
                if step[k] <= floor[k]:
                    continue
                for sign in (1, -1):
                    trial = dict(best)
                    trial[k] += sign * step[k]
                    e = score(trial, blur)
                    if e < err:
                        best, err = trial, e
                        step[k] *= 1.4 * sign
                        break
                else:
                    step[k] *= 0.4
                step[k] = abs(step[k])
            if best != before and time.time() < limit:
                # repeat the whole sweep's move: follows coupled dimensions
                trial = {k: 2 * v - before[k] if k in names else v for k, v in best.items()}
                e = score(trial, blur)
                if e < err:
                    best, err = trial, e
    img = scorer.render(build(best))
    final = scorer.error(img)
    print("error %.2f -> %.2f after %d renders" % (first, final, count))
    if final < first:
        for k in names:
            print("  %s: %.4g -> %.4g" % (k, ns["P"][k], best[k]))
        save_params(path, best)
        print("updated P in", path)
    sheet(scorer, img)


def main():
    if len(sys.argv) < 5 or sys.argv[1] not in ("check", "orient", "fit"):
        sys.exit(__doc__)
    mode, part, draw, target = sys.argv[1:5]
    ns = run_file(part)
    scorer = Scorer(run_file(draw)["draw"], target)
    if mode == "check":
        report(scorer, ns["result"])
    elif mode == "orient":
        orient(scorer, ns["result"])
    else:
        fit(scorer, part, ns, float(sys.argv[5]) if len(sys.argv) > 5 else 90.0)


main()
