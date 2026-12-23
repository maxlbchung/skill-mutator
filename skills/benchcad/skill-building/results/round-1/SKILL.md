---
name: benchcad
description: Reconstructing a mechanical part as a parametric CadQuery program from rendered views of it.
---

# CAD from rendered views

The score is solid overlap, so wall thickness, bore size and recess depth matter as much as the
outline. Everything needed about cameras is below; do not spend steps reading the renderer source.
`PY` below means the CadQuery Python launcher the task provides.

## 1. Look, then name the part and its axes

View the composite once. If a feature is unclear, enlarge that one region 3x and view it.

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
- Parts are axis-aligned. If a tilted plane seems needed, the axis was misread.

Name the part (bracket, flanged pipe, elbow, tee, link, pillow block, handwheel, screw, stepped
shaft, hub, slide, bellows, drill...) and build it the way a designer would: a few primitives,
symmetric, equal holes on a regular pattern. Commonly misread:

- Discs in a row with sloping flanks = one revolved zigzag profile (bellows), not flat washers.
- Two or three slabs joined at right angles = bracket. Close parallel edge lines are the two sides of
  a slab: their spacing is its thickness.
- Pipe, elbow, tee, flanged body: hollow right through; the bore ring at an open end gives the wall.
- Openings: decide through or blind by checking the views of BOTH opposite faces. Something open or
  recessed on one face only is a pocket; model its depth. Never omit a cavity because the outline
  already matches.
- Handwheel: rim, hub, spokes, and a handle post whose height can set the whole Z extent.
- Twist drill: deep flutes remove about half of the round section; plain shank if one is visible.
- Slides/rails: draw the end-face polygon (trapezoid, T, dovetail) and extrude it.

## 2. Write the part with its dimensions in `P`

Write the program directly to the required output path in this shape:

```python
import cadquery as cq
P = dict(od=0.40, bore=0.22, flange_t=0.08)   # floats only: every uncertain dimension
def build(P):
    L = 1.0                                   # longest dimension: constant, not in P
    body = cq.Workplane("XY").circle(P["od"]/2).extrude(L)
    body = body.union(cq.Workplane("XY").circle(0.35).extrude(P["flange_t"]))
    return body.cut(cq.Workplane("XY").circle(P["bore"]/2).extrude(L))
result = build(P)
```

Use 3-9 parameters; tie symmetric or repeated features to one parameter; keep counts outside `P`.
Workplane normals: "XY" extrudes +Z, "YZ" +X, but "XZ" extrudes toward **-Y**. `box` and `cylinder`
are centred. For a pipe bend, sweep a circle along line + arc + line, once for the outside and once
for the bore, then cut. For helical flutes, draw the whole cross-section centred on the axis and
`twistExtrude` it (an offset circle twists about its own centre).

Also write a small `draw.py` defining `draw(result, png)` that exports `result` to `png + ".step"` and
renders that to `png` with the export/render helpers the task provides.

## 3. Check the shape

`PY ./skill/fit.py check PART draw.py TARGET` prints the error and the path of a sheet
(target | candidate | difference). View the sheet and ask, in this order:

1. Same orientation in all four views? If not, fix it from the table. If still unsure, run
   `PY ./skill/fit.py orient PART draw.py TARGET`, which ranks all 24 rotations, and use the best one.
2. Is every edge line and opening in the target also in the candidate, and nothing extra? Fix missing
   or wrong features now: fitting cannot repair a wrong shape.

## 4. Fit the dimensions

`PY ./skill/fit.py fit PART draw.py TARGET 90` tunes the floats in `P` against all pixels and rewrites
`P` in the file. Do not write your own optimizer, silhouette carving or visual hull: opposite views
share one outline, so outlines alone leave the inside and the thickness undetermined.

View the new sheet once. If a feature is still visibly different, correct the shape and fit once more.
If a dimension became absurd (wall near zero, feature vanished), the shape is wrong, not the number.
Otherwise stop.

## 5. Finish

Run the output file on its own with `PY` to confirm it builds, then answer in one or two sentences.
If the script fails for a reason you cannot fix in one try, compare by eye and adjust `P` by hand.
