# Bellows (along Y)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

One zigzag profile, crest at both ends. Crests often shrink steadily from one end to the other: compare the two end discs.

```python
import cadquery as cq
P = dict(crest0=0.21, crest1=0.19, valley0=0.12, valley1=0.12, bore=0.09, n=6)   # n = number of valleys
def build(P):
    assert 0 < P["bore"] < min(P["valley0"], P["valley1"])
    m = 2 * P["n"]
    pts = [(P["bore"], 0.0)]
    for i in range(m + 1):
        k = "valley" if i % 2 else "crest"
        pts.append((P[k+"0"] + (P[k+"1"] - P[k+"0"]) * i / m, i / m))
    pts.append((P["bore"], 1.0))
    return cq.Workplane("XY").polyline(pts).close().revolve(360, (0,0,0), (0,1,0))
result = build(P)
```

Count the crests in the zoom, then confirm with `sweep ... n=5,6,7,8`. The bore shows only as a ring in an end
face: after fitting run `sweep ... bore=` with five values from half the valley radius up to just below it.
