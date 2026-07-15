---
name: canitedit
description: >
  Apply a requested change to existing code — fix a bug, add a capability, or adjust
  behavior — delivering the complete edited version with everything not named by the
  request still working exactly as before. Use whenever the deliverable is an edit to
  code you were given rather than code written from scratch.
---

# canitedit

## Method

1. Restate the request as concrete behavior: which inputs must now produce which
   outputs. A terse request still implies exact cases — infer them from the code's
   structure and pin them down before editing.
2. Read the existing code enough to locate the smallest region that produces the
   current behavior.
3. Make the minimal edit that produces the requested behavior; keep every existing
   name, signature, and behavior the request doesn't mention — callers you can't see
   may rely on them.
4. Write and run concrete checks against the edited code: cases exercising the
   requested change, plus cases confirming untouched behavior still works.
5. Fix what fails and re-run until clean; verify before finishing.
