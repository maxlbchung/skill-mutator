"""Compare a parametric CadQuery part with a target image, find its orientation,
or fit its dimensions, using ALL pixels (faces, bores and edges, not just outline).

usage: fit.py zoom   TARGET                      enlarged copy for reading details
       fit.py check  PART DRAW TARGET            error + side-by-side sheet
       fit.py orient PART DRAW TARGET            rank the 24 axis-aligned rotations
       fit.py fit    PART DRAW TARGET [SECONDS]  tune the floats in P, rewrite PART
                                                 (default 240 seconds)
       fit.py sweep  PART DRAW TARGET KEY=1,2,3 KEY=0:90:15 ...
                                                 try every combination of values of
                                                 entries of P, keep the best in PART

PART   .py file leaving the solid in `result`; `fit` and `sweep` also need a
       top-level dict `P` that `result` is computed from. `fit` tunes its floats;
       integers (counts) change only by `sweep`. Names ending in _deg are angles.
DRAW   .py file defining draw(result, png_path), which renders like the target.
TARGET image to match, a 2x2 composite of four views.
"""
import ast
import itertools
import os
import random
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


class Part:
    """The part file as a function of P, including anything done on the `result` line."""

    def __init__(self, path):
        self.path = path
        with open(path) as fh:
            tree = ast.parse(fh.read())
        self.P = {k: float(v) if k.endswith("_deg") else v
                  for k, v in (run_file(path).get("P") or {}).items()}
        if not self.P:
            sys.exit("the part file needs a top-level dict P of dimensions")
        tree.body = [n for n in tree.body if not (
            isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "P")]
        self.code = compile(tree, path, "exec")

    def solid(self, params):
        ns = {"__name__": "loaded", "__file__": self.path, "P": dict(params)}
        exec(self.code, ns)
        return ns["result"]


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


def quadrants(img):
    w, h = img.size[0] // 2, img.size[1] // 2
    return [img.crop((x, y, x + w, y + h)) for y in (0, h) for x in (0, w)]


def zoom(target):
    img = Image.open(target).convert("RGB")
    k = 1100 / max(img.size)
    path = os.path.join(TMP, "zoom.png")
    img.resize((int(img.size[0] * k), int(img.size[1] * k)), Image.LANCZOS).save(path)
    print("enlarged target:", path)


def sheet(scorer, img):
    diff = scorer.diff(img, 0)
    inverse = Image.fromarray(255 - np.clip(diff, 0, 255).astype(np.uint8))
    side = 330
    out = Image.new("RGB", (4 * side, 3 * side), "white")
    for row, picture in enumerate((scorer.target, img, inverse)):
        for col, view in enumerate(quadrants(picture)):
            view = view.resize((side - 6, side - 6), Image.LANCZOS)
            out.paste(view, (col * side + 3, row * side + 3))
    path = os.path.join(TMP, "sheet.png")
    out.save(path)
    h, w = diff.shape[0] // 2, diff.shape[1] // 2
    parts = [diff[y:y + h, x:x + w].sum() for y in (0, h) for x in (0, w)]
    total = max(1.0, float(sum(parts)))
    print("share of error per view 0-3:", ["%d%%" % (100 * p / total) for p in parts])
    print("sheet (rows: target, candidate, difference; columns: views 0-3):", path)


def verdict(err):
    if err > 20:
        print("=> WRONG PROPORTIONS, WRONG AXIS OR WRONG KIND OF PART: correct that before fitting.")
    elif err > 3:
        print("=> SHAPE STILL WRONG: a feature is missing, extra, or misplaced. Not finished.")
    elif err > 1:
        print("=> close: look for one remaining feature or a wrong depth, wall or bore.")
    else:
        print("=> good match.")


def report(scorer, solid):
    box = solid.val().BoundingBox()
    size = [box.xmax - box.xmin, box.ymax - box.ymin, box.zmax - box.zmin]
    print("extents x/y/z, longest = 1:", [round(s / max(size), 3) for s in size])
    start = time.time()
    img = scorer.render(solid)
    print("error %.2f   (%.1f s per render)" % (scorer.error(img), time.time() - start))
    verdict(scorer.error(img))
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


def sweep(scorer, path, specs, seconds=480):
    part = Part(path)
    choices = {}
    for spec in specs:
        key, _, text = spec.partition("=")
        if key not in part.P or not text:
            sys.exit("%s: expected KEY=values with KEY one of %s" % (spec, list(part.P)))
        if ":" in text:
            lo, hi, by = (float(v) for v in text.split(":"))
            if by <= 0:
                sys.exit("%s: the step must be positive" % spec)
            values = [lo + i * by for i in range(int((hi - lo) / by + 1e-6) + 1)]
        else:
            values = [float(v) for v in text.split(",") if v]
        whole = isinstance(part.P[key], int) and all(v == int(v) for v in values)
        choices[key] = [int(v) if whole else v for v in values]
    combos = [dict(zip(choices, c)) for c in itertools.product(*choices.values())]
    random.Random(0).shuffle(combos)     # if time runs out, the sample is still spread out
    combos.insert(0, {k: part.P[k] for k in choices})
    start, ranked, failure = time.time(), [], None
    for combo in combos:
        if time.time() - start > seconds:
            print("time limit: tried %d of %d combinations" % (len(ranked), len(combos)))
            break
        try:
            img = scorer.render(part.solid(dict(part.P, **combo)))
            ranked.append((scorer.error(img, 2), len(ranked), combo))
        except Exception as exc:
            failure = exc
    if not ranked:
        sys.exit("no combination builds: %r" % failure)
    ranked.sort(key=lambda item: item[:2])
    for err, _, combo in ranked[:6]:
        print("blurred error %.2f: %s" % (err, ", ".join("%s=%.4g" % kv for kv in combo.items())))
    print("worst %.2f, %d tried in %.0f s" % (ranked[-1][0], len(ranked), time.time() - start))
    best = dict(part.P, **ranked[0][2])
    save_params(path, best)
    print("best values are now in P of", path)
    img = scorer.render(part.solid(best))
    print("error %.2f" % scorer.error(img))
    verdict(scorer.error(img))
    sheet(scorer, img)


def fit(scorer, path, seconds):
    part = Part(path)
    best = dict(part.P)

    def size(k, value):
        # typical magnitude of a parameter, for step lengths
        return max(abs(value), 90.0) if k.endswith("_deg") else abs(value) or 0.25

    names = [k for k, v in best.items() if isinstance(v, float)]
    if not names:
        sys.exit("P has no float values to tune (write 1.0, not 1)")
    start, count = time.time(), 0

    def draw(params):
        nonlocal count
        count += 1
        try:
            return scorer.render(part.solid(params))
        except Exception:
            return None

    def score(params, blur):
        img = draw(params)
        return float("inf") if img is None else scorer.error(img, blur)

    def signed(img, blur):
        # signed grey difference, thinned: the residual vector for least squares
        scorer.diff(img, blur)
        d = (pixels(img, blur) - scorer.blurred[blur]).mean(axis=2)
        return d[::2, ::2].ravel()

    def scan(best, limit):
        # try big changes of one dimension at a time, to leave a wrong valley
        err = score(best, 5)
        for k in names:
            origin = best[k]
            turns = [origin + a for a in (-60, -30, 30, 60)]
            sizes = [origin * f for f in (0.5, 0.75, 1.35, 2.0)]
            for value in turns if k.endswith("_deg") else sizes:
                if time.time() > limit:
                    return best
                trial = dict(best)
                trial[k] = value
                e = score(trial, 5)
                if e < 0.98 * err:
                    best, err = trial, e
        return best

    def least_squares(best, blur, frac, limit):
        # damped Gauss-Newton: moves coupled dimensions together
        img = draw(best)
        if img is None:
            return best
        err, damp = scorer.error(img, blur), 0.01
        for _ in range(8):
            base, columns = signed(img, blur), []
            for k in names:
                if time.time() > limit:
                    return best
                h = frac * size(k, best[k])
                trial = dict(best)
                trial[k] += h
                moved = draw(trial)
                columns.append(np.zeros_like(base) if moved is None
                               else (signed(moved, blur) - base) / h)
            jac = np.stack(columns, axis=1).astype(np.float64)
            normal, grad = jac.T @ jac, jac.T @ base.astype(np.float64)
            scale = np.diag(normal) + 1e-6 * max(1.0, float(np.trace(normal)))
            improved = False
            for _ in range(4):
                if time.time() > limit:
                    return best
                move = -np.linalg.solve(normal + damp * np.diag(scale), grad)
                trial = dict(best)
                for k, m in zip(names, move):
                    cap = 0.3 * size(k, best[k])
                    trial[k] = best[k] + float(np.clip(m, -cap, cap))
                moved = draw(trial)
                e = float("inf") if moved is None else scorer.error(moved, blur)
                if e < err:
                    improved = e < 0.99 * err
                    best, err, img, damp = trial, e, moved, damp / 5
                    break
                damp *= 8
            if not improved:
                break
        return best

    def coordinate(best, blur, frac, limit):
        err = score(best, blur)
        step = {k: frac * size(k, best[k]) for k in names}
        floor = {k: 0.04 * step[k] for k in names}
        while time.time() < limit and any(step[k] > floor[k] for k in names):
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
                        step[k] *= 1.4
                        break
                else:
                    step[k] *= 0.4
        return best

    img = draw(best)
    if img is None:
        sys.exit("the part or draw() fails for the starting P: run check to see the error")
    first = saved = scorer.error(img)
    stages = ((least_squares, (4, 0.04), 0.25), (scan, (), 0.5),
              (least_squares, (3, 0.03), 0.7), (coordinate, (1, 0.03), 1.0))
    winner = best
    for stage, options, until in stages:
        best = stage(best, *options, start + seconds * until)
        e = score(best, 1)
        if e < saved:           # keep progress on disk even if interrupted later
            winner, saved = best, e
            save_params(path, winner)
    img = scorer.render(part.solid(winner))
    print("error %.2f -> %.2f after %d renders in %.0f s"
          % (first, saved, count, time.time() - start))
    for k in names:
        old, new = part.P[k], winner[k]
        note = ""
        if not k.endswith("_deg") and (new * old <= 0 or not 0.4 < new / old < 2.5):
            note = "   <- big change: is this feature right?"
        effect = 0.0
        for sign in (1, -1):
            trial = dict(winner)
            trial[k] += sign * 0.06 * size(k, new)
            effect = max(effect, abs(score(trial, 1) - saved))
        if effect < 0.02:
            note += "   <- no visible effect: clamped, hidden or cancelled in the code; value NOT determined"
        print("  %s: %.4g -> %.4g%s" % (k, old, new, note))
    print("P in %s is up to date" % path)
    verdict(saved)
    sheet(scorer, img)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "zoom":
        return zoom(sys.argv[2])
    if len(sys.argv) < 5 or sys.argv[1] not in ("check", "orient", "fit", "sweep"):
        sys.exit(__doc__)
    mode, part, draw, target = sys.argv[1:5]
    scorer = Scorer(run_file(draw)["draw"], target)
    if mode == "check":
        report(scorer, run_file(part)["result"])
    elif mode == "orient":
        orient(scorer, run_file(part)["result"])
    elif mode == "sweep":
        sweep(scorer, part, sys.argv[5:])
    else:
        fit(scorer, part, float(sys.argv[5]) if len(sys.argv) > 5 else 240.0)


main()
