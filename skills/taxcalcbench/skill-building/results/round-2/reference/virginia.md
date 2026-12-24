# Virginia Form 760, tax year 2025

- **Line 1** federal AGI.
- **Line 4 age deduction**: born on or before 1/1/1939: 12,000 flat. Born 1/2/1939–1/1/1961: 12,000 each, reduced $1 for each $1 that (federal AGI − taxable Social Security) exceeds 50,000 (married: 75,000 joint; reduce the combined amount). Do **not** limit it to income.
- **Line 5** taxable Social Security. **Line 6** state refund included in AGI.
- **Line 7 subtractions include all unemployment compensation in AGI**, plus US-obligation interest (1099-INT box 3) and up to 20,000 of disability income (not together with the age deduction).
- **Line 9 and Line 15 may be negative; report the negative number**, not 0.
- **Line 11** standard deduction: 8,750 single, HOH or MFS; 17,500 MFJ. Itemize only if federal was itemized (remove state income tax).
- **Line 12**: 930 per taxpayer, spouse and dependent; 800 for each 65+ and each blind.
- **Line 16** tax, computed on the exact Line 15 amount and then rounded (**no $50 table midpoint**; the same for Line 17): 2% to 3,000; 60 + 3% over 3,000; 120 + 5% over 5,000; 720 + 5.75% over 17,000. Tax is 0 if Line 15 ≤ 0 or VAGI (Line 9) is under the filing threshold of 11,950 (MFJ 23,900).
- **Line 17 spouse tax adjustment** (MFJ, both spouses have income, Line 15 > 3,000):
  1. For each spouse: own VAGI − 930 − 800 for each own 65+/blind. If either is ≤ 0, STA = 0.
  2. s = the smaller result; T = Line 15; `a = min(s, T/2)`; `b = max(T − s, T/2)`.
  3. STA = tax(T) − tax(a) − tax(b), maximum 259. The T/2 step matters: do not skip it.
- **Line 19a/19b** W-2 box 17 per spouse, plus Virginia withholding on that person's 1099s (every type: INT, DIV, B, G, MISC, NEC, K, R).
- **Line 20** estimates; **Line 21** prior-year overpayment applied; **Line 22** extension payment.
- **Line 23**: the best of
  - **refundable** Virginia EITC = 20% × federal EIC (not limited to tax), or
  - low-income credit = 300 × personal and dependent exemptions, limited to Line 18, only if family VAGI ≤ the poverty level (15,650 for 1 person + 5,500 for each additional).
  - Neither is allowed if anyone claims the age deduction or the 65+/blind exemptions, or could be claimed as a dependent.
- **Line 26** = sum of 19a–25. **Line 27** or **Line 28** is the difference with Line 18. **Line 33** use tax if given. **Line 34** = Lines 29–33.
- **Line 35** = Line 27 + Line 34, or Line 34 − Line 28 when positive. **Line 36** = Line 28 − Line 34 when positive.
