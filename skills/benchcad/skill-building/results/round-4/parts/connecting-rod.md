# Connecting rod (long X, ring axes Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

A large ring, a small ring and a straight bar between them, all centred on one mid-plane. The bar is commonly an
H-section: top and bottom flanges with a thinner web, seen as lines running along the bar's side. The bar may be TALLER in Z
than the rings, and is then narrower than the large ring: find its height from the view of its side, not from the rings.

```python
import cadquery as cq
P = dict(r1=0.15, b1=0.08, h1=0.11, r2=0.065, b2=0.04, h2=0.11, bar_w=0.11, bar_h=0.17, fl_t=0.055, web=0.05)
def build(P):
    assert 0 < P["b1"] < P["r1"] and 0 < P["b2"] < P["r2"] and P["web"] < P["bar_w"] and 2*P["fl_t"] < P["bar_h"]
    x2 = 1.0 - P["r1"] - P["r2"]                       # total length 1
    def zcyl(x, r, h):
        return cq.Workplane("XY").center(x, 0).circle(r).extrude(h/2, both=True)
    x0, x1 = 0.9*P["r1"], x2 - 0.9*P["r2"]
    def bar(w, h):
        return cq.Workplane("XY").box(x1 - x0, w, h).translate(((x0 + x1)/2, 0, 0))
    body = bar(P["bar_w"], P["bar_h"]).cut(bar(P["bar_w"]*2, P["bar_h"] - 2*P["fl_t"])).union(bar(P["web"], P["bar_h"]))
    body = body.union(zcyl(0, P["r1"], P["h1"])).union(zcyl(x2, P["r2"], P["h2"]))
    return body.cut(zcyl(0, P["b1"], 1)).cut(zcyl(x2, P["b2"], 1))
result = build(P)
```

Before fitting run `sweep ... bar_w=0.07,0.11,0.15 bar_h=0.07,0.11,0.15,0.19`. For a plain rectangular bar use only
`bar(P["bar_w"], P["bar_h"])` and drop `fl_t` and `web`.
