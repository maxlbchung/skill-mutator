---
name: logic-grid
description: Solve Zebra/Einstein-style logic grid puzzles by deducing the one assignment that satisfies every clue.
---

# logic-grid

## Method

1. Don't trust manual elimination — write a short script that enumerates per-category
   permutations and checks every clue; these puzzles are small enough to brute-force
   exhaustively.
2. Encode every clue as its own predicate and count the predicates against the puzzle's clue
   list — a silently dropped or mistranslated clue is the dominant failure mode.
3. Demand exactly one solution from the search. Zero or several solutions means a clue was
   encoded wrong; fix the encoding rather than picking one arbitrarily.
4. Verify the final grid against every clue by re-reading each one from the puzzle text,
   independently of your encoding.
