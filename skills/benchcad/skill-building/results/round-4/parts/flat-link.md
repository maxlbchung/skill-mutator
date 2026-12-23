# Flat link (long X, thickness Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

Rounded plate, often thin and standing on edge. A round bite out of each end is a full hole centred on the tip.

```python
import cadquery as cq
P = dict(w=0.42, t=0.07, hole=0.07, hole_x=0.50, slot_l=0.58, slot_w=0.10, ch=0.01)
def build(P):
    assert P["slot_l"] > P["slot_w"] > 0 and P["ch"] > 0
    b = cq.Workplane("XY").slot2D(1.0, P["w"]).extrude(P["t"])
    b = b.cut(cq.Workplane("XY").pushPoints([(P["hole_x"], 0), (-P["hole_x"], 0)]).circle(P["hole"]).extrude(P["t"]))
    b = b.cut(cq.Workplane("XY").slot2D(P["slot_l"], P["slot_w"]).extrude(P["t"]))    # only if a slot is visible
    return b.faces(">Z").edges().chamfer(P["ch"]).faces("<Z").edges().chamfer(P["ch"])
result = build(P)
```

Double lines along every rim are that chamfer; without it the error stays high whatever the other sizes are.
