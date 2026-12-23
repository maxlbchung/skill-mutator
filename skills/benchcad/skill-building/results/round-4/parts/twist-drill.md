# Twist drill (along Z)

Replace the numbers with your readings, then check and fit. `sweep ...` = `PY ./skill/fit.py sweep PART draw.py TARGET ...`.

Two opposite flutes leave slightly under half of the round section, with a thin web (about 0.2 of the radius) at the centre.
The point is a shallow cone. Keep `c` and `f` as given until twist and phase are right.

```python
import cadquery as cq
P = dict(d=0.20, c=0.97, f=0.79, twist_deg=360.0, phase_deg=30.0, tip=0.045)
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
`sweep ... twist_deg=-630:630:45 phase_deg=0:150:30`, then `fit`. If the error stays above 3, sweep the twist in
steps of 15 around the best value with `phase_deg=0:150:30` and fit again; only then try
`sweep ... c=0.88,0.97,1.06 f=0.7,0.79,0.87`. If one end is plainly round, union a cylinder there and twist only the rest.
