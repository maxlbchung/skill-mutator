---
name: mmtu
description: Careful reading, navigation, and cell-exact reasoning over data tables of any size or serialization.
---

# mmtu

Working with a data table, precision beats speed:

- Answers copied from a table must be cell-exact — reproduce the value verbatim
  (spacing, punctuation, sign, full precision), never a paraphrase or a rounded form.
- For positional work (row indices, column order, specific cells), count deliberately:
  identify how rows and columns are indexed in this particular table before answering,
  and re-verify the final position by walking back from the answer to the data.
- On large tables, don't skim: locate the relevant region mechanically (scan headers
  first, then the target rows) and confirm you are in the right row AND the right
  column — off-by-one on either axis is the dominant error.
- When the task implies a pattern (values in a column, structure across rows, formulas
  in neighboring cells), infer the pattern from several examples, not one, and check
  your answer against every example before committing.
