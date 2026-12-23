# Handwheel (axis Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

ONE handle post stands on the rim; because each view looks from another corner it appears in a different place in
each, so do not model it twice. It sets the Z extent, commonly 0.5 to 0.8 of the diameter. If the rim is not at
the centre of the view, its offset divided by (0.816 x px per unit) is how far the rim is from mid-height.

```python
import cadquery as cq
P = dict(rim_in=0.40, rim_z=0.13, rim_t=0.10, hub_r=0.10, hub_t=0.13, bore=0.04,
         spoke_w=0.06, spoke_z=0.07, spoke_t=0.05, spoke_deg=0.0,
         grip_r=0.05, grip_pos=0.43, grip_top=0.65, grip_ch=0.02, grip_deg=0.0, n=5)
def build(P):
    def cyl(r, z0, z1):
        return cq.Workplane("XY").circle(r).extrude(z1 - z0).translate((0, 0, z0))
    assert 0 < P["bore"] < P["hub_r"] < P["rim_in"] < 0.5
    body = cyl(0.5, P["rim_z"], P["rim_z"] + P["rim_t"]).cut(cyl(P["rim_in"], -1, 2))
    body = body.union(cyl(P["hub_r"], 0, P["hub_t"]))
    reach, t = P["rim_in"] + 0.02, P["spoke_t"]/2
    zh, zr = P["spoke_z"], P["rim_z"] + P["rim_t"]/2          # spoke mid-height at hub and at rim
    for i in range(P["n"]):
        s = (cq.Workplane("XZ").polyline([(0, zh - t), (reach, zr - t), (reach, zr + t), (0, zh + t)]).close()
             .extrude(P["spoke_w"]/2, both=True))             # slopes from hub up to rim
        body = body.union(s.rotate((0,0,0), (0,0,1), P["spoke_deg"] + 360 * i / P["n"]))
    grip = cyl(P["grip_r"], P["rim_z"] + P["rim_t"]/2, P["grip_top"]).faces(">Z").edges().chamfer(P["grip_ch"])
    grip = grip.translate((P["grip_pos"], 0, 0))
    body = body.union(grip.rotate((0,0,0), (0,0,1), P["grip_deg"]))
    return body.cut(cyl(P["bore"], -1, 2))
result = build(P)
```

The wheel is usually dished: the rim sits higher than the hub and the spokes slope up to it. Flat spokes then fit as
deep thin blades (`spoke_t` two or three times its true value) with an error of 4 to 6. The grip's top edge is chamfered.

Before fitting run `sweep ... grip_deg=0:315:45 grip_top=0.45,0.6,0.75`, then `sweep ... n=3,4,5,6 spoke_deg=0:90:15`.
After fitting, sweep `grip_top` once more around its value (steps of 0.03): it sets the Z extent and tends to stop short.
