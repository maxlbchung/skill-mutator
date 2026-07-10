---
name: clean-csv-lite
description: >
  Clean a messy tabular dataset by fixing value-level data-quality problems — duplicate rows,
  missing-value placeholders, text-encoding and casing noise, and numbers hidden in words or
  formatting — while leaving genuine values untouched. Use whenever a CSV/TSV export needs to
  be cleaned, deduped, or normalized before analysis.
---

# clean-csv-lite

## Method

1. Classify each column first (identifier, text category, or numeric) — the correct fix depends
   on the column's role, and the biggest risk is "fixing" a genuine value. When unsure whether
   an odd value is noise or real, leave it.
2. Cells holding placeholders or impossible entries become blank; never invent a replacement
   value.
3. Verify before finishing: the result parses with the same header and columns, every change
   maps to a specific problem you identified, and rows you had no reason to touch came through
   unchanged.
