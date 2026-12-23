# Splined or serrated hub (axis Z, socket open at +Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

A short cylinder with a toothed socket. The socket's DEPTH decides the volume, the teeth hardly matter. It is
normally blind and deep, about 0.7 of the height.

```python
import cadquery as cq, math
P = dict(h=0.45, r=0.36, depth=0.32)
TOOTH, N = 0.0, 40                      # radial tooth height and count: set after the first fit
def build(P):
    assert 0 < P["depth"] < P["h"] and 0 < P["r"] < 0.5
    pts = []
    for i in range(2 * N):
        a, rr = math.pi * i / N, P["r"] + (TOOTH/2 if i % 2 == 0 else -TOOTH/2)
        pts.append((rr * math.cos(a), rr * math.sin(a)))
    socket = cq.Workplane("XY").workplane(offset=P["h"] - P["depth"]).polyline(pts).close().extrude(1.0)
    return cq.Workplane("XY").circle(0.5).extrude(P["h"]).cut(socket)
result = build(P)
```

1. Fit with `TOOTH = 0`: this finds height, mean radius and depth reliably. Keep these three values from now on.
2. Read the tooth height (often 0.01 to 0.03) and count from the zoom, set `TOOTH` and `N`, and check once. Keep the teeth if the
   error does not rise by more than 0.5. Do not refit or change the depth to suit the teeth, and do not hunt for the exact count.

An error of 1 to 2.5 left on the socket wall is only tooth detail: finish. If both ends show an opening, cut the socket or a
smaller bore right through.
