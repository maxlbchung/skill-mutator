---
name: blocksworld
description: Produce a valid Blocksworld plan — an ordered sequence of pick-up / put-down / stack / unstack actions that transforms a given initial block arrangement into a goal arrangement.
---

# blocksworld

## Method

1. Use the always-valid two-phase plan: unstack top-down every block not already in its final
   position and put it on the table, then build each goal tower bottom-up. It is longer than
   optimal but never illegal — prefer it over clever partial rearrangements.
2. Keep a written state and update it after every single action; invalid plans come from acting
   on stale state (a block assumed clear that isn't, picking up while already holding).
3. Stack a block onto its goal support only once that support is in its own final place and
   clear.
4. Verify by simulating the whole plan from the initial state, checking each action's
   preconditions in turn — one illegal action voids everything after it, so fix the first
   illegal or missing step and re-simulate.
