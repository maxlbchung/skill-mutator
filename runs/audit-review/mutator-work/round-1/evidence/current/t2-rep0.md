═══ task given to the agent ═══
# Task

Dataset t2: normalize the messy CSV in original.csv (trim whitespace, lowercase, drop blank rows, remove duplicate rows) and write the cleaned result.

## Input files

The input file is in your current working directory — read it as needed: `original.csv`.

## Required output

Write your result to `output/cleaned.csv` (relative to your current working directory). Create the `output/` directory if it does not exist.

═══ task files in the cell workspace ═══
── original.csv ──
Name,City,Amount
  DAVE  ,  CHICAGO,107 
 DAVE , CHICAGO,107
,,
 ERIN , HOUSTON,118
  FRANK  ,  PHOENIX,129 
 GRACE , SEATTLE,140
  HEIDI  ,  BOSTON,151

═══ agent's deliverable (output/) ═══
── cleaned.csv ──
name,city,amount
dave,chicago,107
,,
erin,houston,118
frank,phoenix,129
grace,seattle,140
heidi,boston,151

═══ grader result ═══
row_precision: 0.857143 — 6/7 produced rows are correctly normalized
row_recall: 1 — 6/6 expected rows present

═══ trajectory (how the rollout went) ═══
[thinking] plan: apply trim → lower → dedupe to original.csv, then write output/cleaned.csv
[tool] Edit {}
[tool] Edit {}
[tool] Edit {}