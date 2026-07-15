═══ task given to the agent ═══
# Task

Dataset t3: normalize the messy CSV in original.csv (trim whitespace, lowercase, drop blank rows, remove duplicate rows) and write the cleaned result.

## Input files

The input file is in your current working directory — read it as needed: `original.csv`.

## Required output

Write your result to `output/cleaned.csv` (relative to your current working directory). Create the `output/` directory if it does not exist.

═══ task files in the cell workspace ═══
── original.csv ──
Name,City,Amount
 GRACE , PHOENIX,114
  GRACE  ,  PHOENIX,114 
,,
  HEIDI  ,  SEATTLE,125 
 IVAN , BOSTON,136
  JUDY  ,  DENVER,147 
 MALLORY , MIAMI,158
  OLIVIA  ,  AUSTIN,169

═══ agent's deliverable (output/) ═══
── cleaned.csv ──
name,city,amount
grace,phoenix,114
,,
heidi,seattle,125
ivan,boston,136
judy,denver,147
mallory,miami,158
olivia,austin,169

═══ grader result ═══
row_precision: 0.875 — 7/8 produced rows are correctly normalized
row_recall: 1 — 7/7 expected rows present

═══ trajectory (how the rollout went) ═══
[thinking] plan: apply trim → lower → dedupe to original.csv, then write output/cleaned.csv
[tool] Edit {}
[tool] Edit {}
[tool] Edit {}