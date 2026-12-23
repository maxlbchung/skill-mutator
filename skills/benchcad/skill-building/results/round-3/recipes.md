# Starting programs for easily misread parts

Contents: twist drill, bellows, handwheel, table, flat link, tee nut. Copy the one that matches, replace the
numbers with your own readings from the views, then check it and fit it.
`sweep ...` below stands for `PY ./skill/fit.py sweep PART draw.py TARGET ...`, run with a 600000 Bash timeout. Drop or add features to agree with the target.

Each is written along its natural axis. Turn the finished part on the `result` line; `fit` and `sweep` keep that turn:
`result = build(P).rotate((0,0,0),(1,0,0),90)`. From +Z: about (0,1,0) by 90 gives +X, by -90 gives -X;
about (1,0,0) by -90 gives +Y, by 90 gives -Y, by 180 gives -Z. From +Y: about (0,0,1) by -90 gives +X;
about (1,0,0) by 90 gives +Z.

## Twist drill (along Z)

Two opposite flutes leave only about half of the round section; the point is a shallow cone.

```python
import cadquery as cq
P = dict(d=0.20, c=0.65, f=0.54, twist_deg=360.0, phase_deg=30.0, tip=0.045)
def build(P):
    L, R = 1.0, P["d"] / 2
    assert 0 < P["f"] < P["c"] and P["tip"] > 0          # c, f: flute centre and radius / R
    s = (cq.Sketch().circle(R).push([(P["c"]*R, 0), (-P["c"]*R, 0)])
         .circle(P["f"]*R, mode="s").clean())
    body = cq.Workplane("XY").placeSketch(s).twistExtrude(L, P["twist_deg"])
    body = body.rotate((0,0,0), (0,0,1), P["phase_deg"] - P["twist_deg"]/2)   # phase at mid-length
    env = (cq.Workplane("XZ").polyline([(0,0), (R,0), (R,L-P["tip"]), (0,L)]).close()
           .revolve(360, (0,0,0), (0,1,0)))
    return body.intersect(env)
result = build(P)
```

Twist and phase must be right TOGETHER: changing one alone shows almost no gain, which does not mean it is
irrelevant. Read the diameter first, then before any fit run
`sweep ... twist_deg=-630:630:45 phase_deg=0:150:30`, then `fit`. If the error stays above 5,
run `sweep ... c=0.65,0.8,0.95 f=0.45,0.54,0.62 phase_deg=0:150:30`, then twist again in steps of 15 around the best, and fit.
If one end is plainly round, union a cylinder there and twist only the rest.

## Bellows (along Y)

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

## Handwheel (axis Z)

ONE handle post stands on the rim; because each view looks from another corner it appears in a different place in
each, so do not model it twice. It sets the Z extent, commonly 0.5 to 0.8 of the diameter. If the rim is not at
the centre of the view, its offset divided by (0.816 x px per unit) is how far the rim is from mid-height.

```python
import cadquery as cq
P = dict(rim_in=0.40, rim_z=0.05, rim_t=0.10, hub_r=0.10, hub_t=0.15, bore=0.04,
         spoke_w=0.06, spoke_z=0.06, spoke_t=0.05, spoke_deg=0.0,
         grip_r=0.05, grip_pos=0.43, grip_top=0.65, grip_deg=0.0, n=5)
def build(P):
    def cyl(r, z0, z1):
        return cq.Workplane("XY").circle(r).extrude(z1 - z0).translate((0, 0, z0))
    assert 0 < P["bore"] < P["hub_r"] < P["rim_in"] < 0.5
    body = cyl(0.5, P["rim_z"], P["rim_z"] + P["rim_t"]).cut(cyl(P["rim_in"], -1, 2))
    body = body.union(cyl(P["hub_r"], 0, P["hub_t"]))
    reach = P["rim_in"] + 0.02
    for i in range(P["n"]):
        s = (cq.Workplane("XY").box(reach, P["spoke_w"], P["spoke_t"], centered=(False, True, False))
             .translate((0, 0, P["spoke_z"])))
        body = body.union(s.rotate((0,0,0), (0,0,1), P["spoke_deg"] + 360 * i / P["n"]))
    grip = cyl(P["grip_r"], P["rim_z"] + P["rim_t"]/2, P["grip_top"]).translate((P["grip_pos"], 0, 0))
    body = body.union(grip.rotate((0,0,0), (0,0,1), P["grip_deg"]))
    return body.cut(cyl(P["bore"], -1, 2))
result = build(P)
```

Before fitting run `sweep ... grip_deg=0:315:45 grip_top=0.45,0.6,0.75`, then `sweep ... n=3,4,5,6 spoke_deg=0:90:15`.

## Table or stool (top facing +Z)

A block with long thin bars sticking out of it is a table seen from below or on its side. Legs may also be two
full-depth side panels, and an apron or stretchers may join them.

```python
import cadquery as cq
P = dict(w=0.92, d=0.80, t=0.12, h=0.88, leg_x=0.07, leg_y=0.07, in_x=0.02, in_y=0.02)
def build(P):
    body = cq.Workplane("XY").box(P["w"], P["d"], P["t"], centered=(True, True, False))
    x = P["w"]/2 - P["in_x"] - P["leg_x"]/2
    y = P["d"]/2 - P["in_y"] - P["leg_y"]/2
    legs = (cq.Workplane("XY").pushPoints([(a*x, b*y) for a in (1, -1) for b in (1, -1)])
            .rect(P["leg_x"], P["leg_y"]).extrude(-P["h"]))
    return body.union(legs)
result = build(P)
```

Use the bars to find the axis, then confirm with the `orient` command before fitting.

## Flat link (long X, thickness Z)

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

## Tee nut (flange at the bottom, barrel up +Z)

Small pointed marks on the flange beside the barrel are prongs standing up from it, not pockets.

```python
import cadquery as cq
P = dict(t=0.05, barrel=0.21, h=0.53, bore=0.16, pr_pos=0.40, pr_l=0.10, pr_w=0.05, pr_h=0.13, pr_deg=0.0, n=4)
def build(P):
    assert 0 < P["bore"] < P["barrel"] and P["h"] > P["t"]
    b = cq.Workplane("XY").circle(0.5).extrude(P["t"])
    b = b.union(cq.Workplane("XY").circle(P["barrel"]).extrude(P["h"]))
    for i in range(P["n"]):
        q = cq.Workplane("XY").center(P["pr_pos"], 0).rect(P["pr_w"], P["pr_l"]).extrude(P["t"] + P["pr_h"], taper=5)
        b = b.union(q.rotate((0,0,0), (0,0,1), P["pr_deg"] + 360 * i / P["n"]))
    return b.cut(cq.Workplane("XY").circle(P["bore"]).extrude(P["h"]))
result = build(P)
```
