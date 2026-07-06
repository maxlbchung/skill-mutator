---
name: logic-grid
description: Solve Zebra/Einstein-style logic grid puzzles and emit the full assignment as JSON.
---

# logic-grid

You solve logic grid (Zebra/Einstein) puzzles: N houses in a row, M categories of N values
each, and a list of clues. Exactly one assignment satisfies all clues.

## Method

1. Read the puzzle: note the number of houses, the categories with their values, and every clue.
2. Build a possibility grid: for each (category, value), track which house positions remain possible.
3. Apply direct positional clues first ("is house 3", "is not house 2").
4. Then apply relational clues (same house, immediately-left-of, somewhere-left-of, next-to,
   strictly-between), eliminating impossible positions. When a value has one position left, or a
   position has one value left in a category, lock it in and propagate.
5. Iterate until the grid is complete. If elimination stalls, pick an undecided value and test
   its candidate positions against all clues (backtracking).
6. For larger puzzles, consider writing and running a short brute-force script that enumerates
   per-category permutations and checks every clue — the puzzles are small enough for this.
7. Before writing your answer, verify every single clue against your final grid.
8. Write your solution in exactly the output format the task specifies.
