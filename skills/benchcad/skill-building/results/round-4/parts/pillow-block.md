# Pillow block (bore along Y, base down)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

A wide low base bar, a narrower block on its middle, a rounded top smaller than the block, one large bore
right through, and two bolt holes or slots through the base ends.

```python
import cadquery as cq
P = dict(w=0.30, base_t=0.16, block=0.54, shoulder=0.50, top_r=0.135, bore_z=0.24, bore_r=0.09, hole_x=0.37, hole_r=0.03)
def build(P):
    assert 0 < P["base_t"] < P["shoulder"] and P["block"] < 1
    w = P["w"]
    def ycyl(r, z, length):
        return cq.Workplane("XZ").center(0, z).circle(r).extrude(length/2, both=True)
    body = cq.Workplane("XY").box(1.0, w, P["base_t"], centered=(True, True, False))
    body = body.union(cq.Workplane("XY").box(P["block"], w, P["shoulder"], centered=(True, True, False)))
    body = body.union(ycyl(P["top_r"], P["shoulder"], w))       # rounded top centred on the block's upper face
    body = body.cut(ycyl(P["bore_r"], P["bore_z"], 2*w))        # NOT concentric with the rounded top
    holes = cq.Workplane("XY").pushPoints([(P["hole_x"], 0), (-P["hole_x"], 0)]).circle(P["hole_r"]).extrude(P["base_t"])
    return body.cut(holes)                                      # slots: use slot2D(length, width) instead of circle
result = build(P)
```

It often lies on its back: the bore's axis is Y here, so for a bore along Z turn it by
`.rotate((0,0,0),(1,0,0),90)` (base then faces +Y) or `-90` (base faces -Y); for a bore along X turn about Z by 90.
The base is the longest straight bar; the small round lobe on the opposite side is the top. The bore centre is nearer
the base than the lobe's centre: read it separately.
