# Turnbuckle (long X)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

A long square block with a round pin at each end and a long window in every side face. The windows of
the Y faces and of the Z faces both go right through and cross, so the middle is only FOUR thin corner bars. What looks
like a central rib or two parallel slots in one face is the far corner bar seen through the window.

```python
import cadquery as cq
P = dict(block=0.70, s=0.18, win_l=0.47, win=0.10, pin_d=0.14, bore=0.06)
def build(P):
    assert P["win_l"] < P["block"] < 1 and P["win"] < P["s"] and 0 < P["bore"] < P["pin_d"]
    s, wl, win = P["s"], P["win_l"], P["win"]                   # square section, same window on all sides
    body = cq.Workplane("XY").box(P["block"], s, s)
    body = body.union(cq.Workplane("YZ").circle(P["pin_d"]/2).extrude(0.5, both=True))
    body = body.cut(cq.Workplane("XY").box(wl, 2*s, win)).cut(cq.Workplane("XY").box(wl, win, 2*s))
    deep = (1 - P["block"])/2 + 0.03                            # end bores run the whole pin
    for x in (-0.5, 0.5 - deep):
        body = body.cut(cq.Workplane("YZ").workplane(offset=x).circle(P["bore"]/2).extrude(deep))
    return body
result = build(P)
```

- No ring visible on the pin's end faces: delete the bores and `bore`.
- The bars are thin, so small errors in `s` and `win` cost much overlap: keep the section square unless the
  Y and Z faces clearly differ, and fit twice.
