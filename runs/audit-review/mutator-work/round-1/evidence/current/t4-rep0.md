═══ task given to the agent ═══
# Task

Dataset t4: normalize the messy CSV in original.csv (trim whitespace, lowercase, drop blank rows, remove duplicate rows) and write the cleaned result.

## Input files

The input file is in your current working directory — read it as needed: `original.csv`.

## Required output

Write your result to `output/cleaned.csv` (relative to your current working directory). Create the `output/` directory if it does not exist.

═══ task files in the cell workspace ═══
── original.csv ──
Name,City,Amount
  JUDY  ,  BOSTON,121 
 JUDY , BOSTON,121
,,
 MALLORY , DENVER,132
  OLIVIA  ,  MIAMI,143 
 PEGGY , AUSTIN,154

═══ agent's deliverable (output/) ═══
── cleaned.csv ──
name,city,amount
judy,boston,121
,,
mallory,denver,132
olivia,miami,143
peggy,austin,154

═══ grader result ═══
row_precision: 0.833333 — 5/6 produced rows are correctly normalized
row_recall: 1 — 5/5 expected rows present

═══ trajectory (how the rollout went) ═══
[thinking] plan: apply trim → lower → dedupe to original.csv, then write output/cleaned.csv
[tool] Edit {}
[tool] Edit {}
[tool] Edit {}