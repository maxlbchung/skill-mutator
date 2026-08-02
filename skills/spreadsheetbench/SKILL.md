---
name: spreadsheetbench
description: Carry out a user's requested manipulation on an Excel workbook and save the result in place — computed values, types preserved.
---

# spreadsheetbench

## Method

1. Inspect before editing: list the sheets, locate headers and used ranges, and read the
   actual cell values and types (numbers, text, dates, blanks) the request refers to —
   real workbooks are messier than their descriptions.
2. Do the computation in code (e.g. Python + openpyxl) and write the RESULTS as literal
   values. A formula string saved without its computed result is invisible to any
   consumer that does not recalculate the workbook.
3. Preserve types: keep numbers numeric, dates as date objects, text as text — don't
   stringify values that started life as numbers or dates.
4. Before finishing, re-open the saved workbook and confirm the intended values landed in
   the intended cells on the intended sheet.
