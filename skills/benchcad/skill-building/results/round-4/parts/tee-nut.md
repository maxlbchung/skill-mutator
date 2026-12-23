# Tee nut (flange at the bottom, barrel up +Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

Small pointed marks on the flange beside the barrel are tapered prongs standing up from it, not pockets or holes.

```python
import cadquery as cq
P = dict(t=0.053, barrel=0.21, h=0.53, bore=0.16, ch=0.01,
         pr_pos=0.37, pr_l=0.09, pr_w=0.09, pr_h=0.13, pr_deg=0.0, n=4)
def build(P):
    assert 0 < P["bore"] < P["barrel"] and P["h"] > P["t"] > P["ch"] > 0
    b = cq.Workplane("XY").circle(0.5).extrude(P["t"]).faces("<Z").edges().chamfer(P["ch"])
    b = b.union(cq.Workplane("XY").circle(P["barrel"]).extrude(P["h"]).faces(">Z").edges().chamfer(P["ch"]))
    for i in range(P["n"]):
        q = (cq.Workplane("XY").workplane(offset=P["t"]).center(P["pr_pos"], 0)
             .rect(P["pr_w"], P["pr_l"]).extrude(P["pr_h"], taper=10))
        b = b.union(q.rotate((0,0,0), (0,0,1), P["pr_deg"] + 360 * i / P["n"]))
    return b.cut(cq.Workplane("XY").circle(P["bore"]).extrude(P["h"]))
result = build(P)
```

The flange is thin, so its thickness is most of the volume error. If the rims show a step or double line, keep the
chamfer `ch`: without it the fit makes the flange and the barrel too short and stalls near an error of 2. If the rims
are single clean lines, remove `ch`. After the fit, `sweep ... t=` with five values from 0.8 to 1.3 times the fitted one.
