---
name: wikitablequestions
description: Answer questions about a data table by computing over its parsed cells instead of eyeballing the rendered text.
---

# wikitablequestions

## Method

1. Parse the table with a script and a real CSV parser; inspect the header and a few rows to learn column meanings and spot hazards (footer/total rows, repeated headers, mixed units, footnote marks).
2. Normalize columns you will compute over: strip thousands separators, currency and unit suffixes, and citation marks; parse dates; keep the original cell text alongside the cleaned value.
3. For each question, name the operation (lookup, count, sum, difference, argmax/argmin, comparison, position) and compute it in code over the parsed rows — never by reading the rendered table.
4. Resolve positional wording ("last", "previous", "above", "first to...") against the table's own row order unless the question demands a sorted order, and check for ties or duplicate key values before answering.
5. When the answer is a value from a cell, reproduce the cell text exactly; keep computed numbers plain.
6. Verify before finishing: recompute every answer a second, independent way (different column path or a hand check of the matching row), and confirm no question was left unanswered.
