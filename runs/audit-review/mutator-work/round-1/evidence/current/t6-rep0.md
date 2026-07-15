═══ task given to the agent ═══
# Task

Dataset t6: normalize the messy CSV in original.csv (trim whitespace, lowercase, drop blank rows, remove duplicate rows) and write the cleaned result.

## Input files

The input file is in your current working directory — read it as needed: `original.csv`.

## Required output

Write your result to `output/cleaned.csv` (relative to your current working directory). Create the `output/` directory if it does not exist.

═══ task files in the cell workspace ═══
── original.csv ──
Name,City,Amount
  WALTER  ,  NEW YORK,135 
 WALTER , NEW YORK,135
,,
 ALICE , LOS ANGELES,146
  BOB  ,  CHICAGO,157 
 CAROL , HOUSTON,168
  DAVE  ,  PHOENIX,179 
 ERIN , SEATTLE,100

═══ agent's deliverable (output/) ═══
── cleaned.csv ──
name,city,amount
walter,new york,135
,,
alice,los angeles,146
bob,chicago,157
carol,houston,168
dave,phoenix,179
erin,seattle,100

═══ grader result ═══
row_precision: 0.875 — 7/8 produced rows are correctly normalized
row_recall: 1 — 7/7 expected rows present

═══ trajectory (how the rollout went) ═══
[thinking] plan: apply trim → lower → dedupe to original.csv, then write output/cleaned.csv
[tool] Edit {}
[tool] Edit {}
[tool] Edit {}