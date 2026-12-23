---
name: cad-from-views
description: Reconstructing a mechanical part as a parametric CadQuery program from rendered views of it.
---

# CAD from rendered views

The goal is matching solid volume, so wall thickness, bore size and recess depth matter as much as the
outline. Everything needed about cameras is below; do not spend steps reading the renderer source.
`PY` below means the CadQuery Python launcher the task provides.

## 1. Look, then name the part and its axes

Run `PY ./skill/fit.py zoom TARGET` and view the enlarged composite it prints (skip the small
original). `fit.py` needs no reading: its commands are all given below. Run everything from the
starting directory; do not `cd`.

Orthographic views, Z always up. For the usual four diagonal cameras:

| camera at | faces you see | +X points | +Y points | X line | Y line |
|---|---|---|---|---|---|
| (-1,-1,-1) | -X -Y -Z (from below) | right-down | left-down | `\` | `/` |
| (1,1,1) | +X +Y +Z (from above) | left-down | right-down | `/` | `\` |
| (1,-1,1) | +X -Y +Z (from above) | right-down | right-up | `\` | `/` |
| (-1,1,-1) | -X +Y -Z (from below) | left-down | left-up | `/` | `\` |

- Long axis: vertical = Z; otherwise read its slope in the first view: `\` = X, `/` = Y.
- Which end or side a head, flange, boss or recess is on: see which views show that face.
- Every axis is foreshortened equally: length in px = 0.816 x (px per unit) x length, so ratios of
  lengths measured along the axis directions are true ratios. A circle's full diameter shows as the
  long axis of its ellipse, which is NOT foreshortened (divide by px per unit only).
- The centre of each view is the centre of the part's bounding box. A tall feature can run off the
  edge of a view: its end is then invisible, so take the visible opposite end's distance from the
  centre and double it to get the full extent. Do not end the feature where the picture ends.
- Parts are axis-aligned. If a tilted plane seems needed, the axis was misread.

**If the part resembles a row below, read that one file now** and start from its program: it already handles the
traps that make this part fail. Match by what you see, not by the name you first thought of. Read no other row's file.

| what you see | read |
|---|---|
| long round bar with spiral grooves | `./skill/parts/twist-drill.md` |
| row of discs with sloping flanks, zigzag outline | `./skill/parts/bellows.md` |
| ring with spokes and a handle post | `./skill/parts/handwheel.md` |
| slab or hollow box with four legs or bars (any way up) | `./skill/parts/table.md` |
| flat plate with rounded ends and end holes | `./skill/parts/flat-link.md` |
| thin round flange, hollow barrel, small spikes or marks around it | `./skill/parts/tee-nut.md` |
| long square block with side windows or slots, round pin at each end | `./skill/parts/turnbuckle.md` |
| base bar, block with a rounded top, large cross bore, bolt holes | `./skill/parts/pillow-block.md` |
| large ring and small ring joined by a bar | `./skill/parts/connecting-rod.md` |
| pipe with flanges and a side branch | `./skill/parts/tee-pipe.md` |
| short cylinder with a toothed or serrated socket | `./skill/parts/splined-hub.md` |

Otherwise name the part (bracket, flanged pipe, elbow, screw, stepped shaft, cap, slide...)
and build it the way a designer would: a few primitives, symmetric, equal holes on a regular pattern. Commonly misread:

- Small marks beside a boss may be things standing up (prongs, ribs), not pockets: check their shading and
  whether they cross the outline in another view.
- Thin double lines along the rims = a chamfer on those edges: model it.
- Two or three slabs joined at right angles = bracket. Close parallel edge lines are the two sides of
  a slab: their spacing is its thickness.
- Pipe, elbow, flanged body: hollow right through; the bore ring at an open end gives the wall.
- A box, slab or bar is rarely square: give X, Y and Z sizes separate parameters.
- A rounded outline and a bore near it need not share a centre: give each its own position.
- Two concentric circles on a solid pin's end = chamfer, not a bore. A bore shows its inner wall.
- Bent pipe: smooth arc at the bend unless a sharp mitre line is visible.
- Openings: decide through or blind by checking the views of BOTH opposite faces. Something open or
  recessed on one face only is a pocket; model its depth. Never omit a cavity because the outline
  already matches.
- Slides/rails: draw the end-face polygon (trapezoid, T, dovetail) and extrude it.

## 2. Write the part with its dimensions in `P`

Write the program directly to the required output path in this shape:

```python
import cadquery as cq
P = dict(od=0.40, bore=0.22, flange_t=0.08)   # floats: uncertain dimensions; ints (6, not 6.0): counts
def build(P):
    assert 0 < P["bore"] < P["od"]            # impossible sizes must fail, never be clamped
    L = 1.0                                   # longest dimension: constant, not in P
    body = cq.Workplane("XY").circle(P["od"]/2).extrude(L)
    body = body.union(cq.Workplane("XY").circle(0.35).extrude(P["flange_t"]))
    return body.cut(cq.Workplane("XY").circle(P["bore"]/2).extrude(L))
result = build(P)
```

Use 3-10 parameters; tie only truly repeated features to one parameter. Name every angle `..._deg`. Write
relations between sizes as `assert`, not `min`/`max`: a clamp makes a parameter dead and its value wrong.
Workplane normals: "XY" extrudes +Z, "YZ" +X, but "XZ" extrudes toward **-Y**. `box` and `cylinder`
are centred. For a pipe bend, sweep a circle along line + arc + line, once for the outside and once
for the bore, then cut. To turn the finished part, rotate on the `result` line; `fit` and `sweep` keep that turn:
`result = build(P).rotate((0,0,0),(1,0,0),90)`. From +Z: about (0,1,0) by 90 gives +X, by -90 gives -X;
about (1,0,0) by -90 gives +Y, by 90 gives -Y, by 180 gives -Z. From +Y: about (0,0,1) by -90 gives +X;
about (1,0,0) by 90 gives +Z.

Also write a small `draw.py` defining `draw(result, png)` that exports `result` to `png + ".step"` and
renders that to `png` with the export/render helpers the task provides.

## 3. Check the shape

`PY ./skill/fit.py check PART draw.py TARGET` prints the error and the path of a sheet: one column per
view, rows target / candidate / difference. View the sheet and ask, in this order:

1. Same orientation in all four views? If not, fix it from the table. If still unsure, run
   `PY ./skill/fit.py orient PART draw.py TARGET`, which ranks all 24 rotations, and use the best one.
2. Is every edge line and opening in the target also in the candidate, and nothing extra? Fix missing
   or wrong features now: fitting cannot repair a wrong shape.

An error above 20 means wrong overall proportions, axis or kind of part. Correct these before fitting; if the
proportions already agree, name the part again.

**Counts, angles and directions** (number of teeth, folds or spokes, twist, position of a post) cannot be found
by fitting. Do not write your own loops; try them together, up to about 300 combinations, with
`PY ./skill/fit.py sweep PART draw.py TARGET n=4,5,6 start_deg=0:75:15` (`lo:hi:step`; keys are entries of
`P`; Bash timeout 600000). It saves the best values in the file, rewriting `P` as `{'key': value, ...}`: read that line before editing it. Use it too for a depth or bore you doubt.

## 4. Fit, then let the error decide

`PY ./skill/fit.py fit PART draw.py TARGET 240` tunes the floats in `P` against all pixels and rewrites
`P` in the file. It runs about 4 minutes: set the Bash tool's timeout parameter to 600000 and keep
it in the foreground. Do not write your own
optimizer, silhouette carving or visual hull: outlines leave the inside and thickness undetermined.

View the new sheet, then act on the fitted error:

- **Below 1**: finish.
- **1 to 3**: the outline is right; the likely fault is inside. Recheck bore size, through or blind,
  pocket depth, and small steps or holes you left out. Fix what you find and fit once more.
- **Above 3**: the shape is wrong, even if the outlines agree and only "edge residue" seems left. A
  correct shape usually fits to below 1 or 2, so leftover lines mean faces in the wrong place. Name the solid you
  would see from the target row alone, compare it with your code feature by feature, and change the
  structure: a different part type, a missing or invented feature, separate X/Y/Z sizes, another
  profile or tooth shape, the opposite twist. Then fit again.

Make at most three such corrections, keeping a copy of the file with the lowest error and finishing
with that one. A parameter flagged as a big change, or shrunk to almost nothing, marks the feature
that is wrong. One flagged "no visible effect" was not measured: remove the clamp or overlap that hides it and
sweep it, even when the error is below 1. Never dismiss a visible feature as negligible without modelling it.

If a sweep over a hidden thickness or depth leaves the error flat, the views do not show it. Write no further
tests: use a usual proportion (closing plate about 0.07 of the longest size, blind socket about 0.7 of the height) and finish.

## 5. Finish

Run the output file on its own with `PY` once to confirm it builds (no other validity checks), then
answer in one or two sentences.
If the script fails for a reason you cannot fix in one try, compare by eye and adjust `P` by hand.
