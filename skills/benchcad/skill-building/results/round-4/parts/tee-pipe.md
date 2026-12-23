# Tee pipe fitting (run along Z, branch along +Y)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

The branch is usually a SMALLER pipe than the run: give it its own outside diameter, bore and flange. Sharing the run's
sizes gives matching outlines, an error near 2 and a wrong solid.

```python
import cadquery as cq
P = dict(od=0.26, bore=0.21, fl_d=0.50, fl_t=0.04, z=0.50, reach=0.28, b_od=0.18, b_bore=0.12, b_fl_d=0.29, b_fl_t=0.05)
def build(P):
    assert 0 < P["bore"] < P["od"] < P["fl_d"] and 0 < P["b_bore"] < P["b_od"] < P["b_fl_d"]
    def run(d, z0, z1):
        return cq.Workplane("XY").workplane(offset=z0).circle(d/2).extrude(z1 - z0)
    def branch(d, y0, y1):
        return cq.Workplane("XZ", origin=(0, y0, P["z"])).circle(d/2).extrude(-(y1 - y0))
    t, y = P["fl_t"], P["reach"]
    body = run(P["od"], 0, 1).union(run(P["fl_d"], 0, t)).union(run(P["fl_d"], 1 - t, 1))
    body = body.union(branch(P["b_od"], 0, y)).union(branch(P["b_fl_d"], y - P["b_fl_t"], y))
    return body.cut(run(P["bore"], -1, 2)).cut(branch(P["b_bore"], 0, y + 1))
result = build(P)
```

Fit this first. Add bolt holes last, as constants (count and radius read from the zoom, on every flange that shows
them): they are a tiny share of the volume, and the fit shrinks them to nothing when the count is off.
