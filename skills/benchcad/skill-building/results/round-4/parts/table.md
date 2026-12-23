# Table or stool (top facing +Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

A block with long thin bars sticking out of it is a table seen from below or on its side. A thick box with four
legs and a hollow underside is NOT a thick top: it is a thin top plate plus an apron of four panels between the legs.

```python
import cadquery as cq
P = dict(w=0.92, d=0.78, h=0.93, leg_x=0.07, leg_y=0.07, ap_h=0.35, ap_t=0.10)
def build(P):
    T = 0.07                                          # top plate thickness: see below
    w, d = P["w"], P["d"]
    assert 0 < P["ap_t"] < min(w, d)/2 and 0 < P["ap_h"] < P["h"]
    body = cq.Workplane("XY").box(w, d, T, centered=(True, True, False))
    x, y = (w - P["leg_x"])/2, (d - P["leg_y"])/2     # legs flush with the corners
    legs = (cq.Workplane("XY").pushPoints([(a*x, b*y) for a in (1, -1) for b in (1, -1)])
            .rect(P["leg_x"], P["leg_y"]).extrude(-P["h"]))
    apron = (cq.Workplane("XY").rect(w, d).rect(w - 2*P["ap_t"], d - 2*P["ap_t"]).extrude(-P["ap_h"]))
    return body.union(legs).union(apron)              # no apron visible: delete it and its two parameters
result = build(P)
```

- Without an apron the top's thickness is visible: move `T` into `P` and fit it.
- With a flush apron the top's thickness is hidden and hardly changes the error: keep `T` at 0.07 of the longest size
  and do not spend steps on it. Do not let the fit choose it.
- w, d and h all differ. The feet often run off the edge of the view: get `h` from how far the top is from
  the view centre, and check it with `sweep ... h=` using five values.
- Legs set in from the edge: subtract an inset from `x` and `y`. Legs may also be two full-depth side panels, and
  low stretchers may join them.
- Use the bars to find the axis, then confirm with the `orient` command before fitting.
