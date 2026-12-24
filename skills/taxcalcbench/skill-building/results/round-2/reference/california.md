# California Form 540, tax year 2025

- **Line 7 personal credit is 153 × 1 for single, MFS and head of household; 153 × 2 for MFJ and surviving spouse.** Line 8: 153 per blind person. Line 9: 153 per person 65+. Line 10: 475 per dependent.
- If federal AGI exceeds 252,203 (HOH 378,310; MFJ 504,411), reduce each credit by 6 for every 2,500 (MFS 1,250), or part, of the excess.
- **Line 14 subtractions**: taxable Social Security, unemployment, state refund, US-obligation interest, California lottery winnings.
- **Line 16 additions**: **the federal educator-expense deduction**, the HSA deduction, other states' municipal interest.
- **Line 18**: larger of standard 5,706 (MFJ, HOH, surviving spouse 11,412) or California itemized. California itemized = federal items without state income/sales tax and without the SALT cap; mortgage interest, charity, medical over 7.5% of federal AGI, and investment interest are allowed. If federal AGI is over the Line 7 thresholds, reduce itemized deductions by the smaller of 6% of the excess or 80% of items other than medical, investment interest and casualty.
- **Line 31 tax**: if taxable income ≤ 100,000, first round it to the nearest 100 (the tax table), then apply the schedule.

| Rate | Single/MFS over | MFJ/QSS over | HOH over |
|---|---|---|---|
| 1% | 0 | 0 | 0 |
| 2% | 11,079 | 22,158 | 22,173 |
| 4% | 26,264 | 52,528 | 52,530 |
| 6% | 41,452 | 82,904 | 67,716 |
| 8% | 57,542 | 115,084 | 83,805 |
| 9.3% | 72,724 | 145,448 | 98,990 |
| 10.3% | 371,479 | 742,958 | 505,208 |
| 11.3% | 445,771 | 891,542 | 606,251 |
| 12.3% | 742,953 | 1,485,906 | 1,010,417 |

- **Line 40 child care credit**: only if **federal AGI ≤ 100,000**; above that it is 0. Otherwise federal credit (computed without the tax limit) × 50% (AGI ≤ 40,000), 43% (≤ 70,000), 34% (≤ 100,000).
- **Line 46 renter's credit**: 60 (single/MFS, California AGI ≤ 53,994) or 120 (others, ≤ 107,988). None if the rented property was exempt from property tax, or rent was paid for under half the year.
- **Line 61 AMT**: compute it if there are incentive stock options or large itemized taxes. AMTI = Line 19 + property taxes deducted (**add both** the entered real estate tax and the property tax shown on Form 1098, box 10 or "other") + standard deduction if not itemizing + ISO spread + other preferences. Exemption 92,749 (MFJ 123,667; MFS 61,830), reduced by 25% of AMTI over 347,808 (MFJ 463,745; MFS 231,868). AMT = max(0, 7% × (AMTI − exemption) − Line 31).
- **Line 62** = 1% of taxable income over 1,000,000.
- **Line 64** = 48 + 61 + 62 + 63. Line 48 = Line 31 − exemption credits − other credits, not below 0.
- **Line 71** withholding, W-2 box 17. **Line 72** = California estimates + prior-year refund applied + extension payment. Federal estimated payments do not count.

## Line 75 CalEITC — compute it whenever earned income is above 0 and both earned income and federal AGI are ≤ 32,900

Age 18 or older (no upper limit) or with a child. Not for MFS living with the spouse.
With `m = floor(x/50)*50 + 25`:
`c(x) = max(0, min(rate·m, max, max(max − rate·(m − peak), slope·(32,900 − m))))`

| Children | rate | max | peak | slope |
|---|---|---|---|---|
| 0 | 0.065025 | 302 | 4,644 | 0.00920 |
| 1 | 0.289 | 2,016 | 6,976 | 0.03008 |
| 2 | 0.34 | 3,339 | 9,821 | 0.04195 |
| 3+ | 0.3825 | 3,756 | 9,820 | 0.04255 |

Compute c(California earned income) and c(federal AGI) and take the smaller. A low-wage single filer with no children usually does qualify.

- **Line 76 young child credit**: 1,189 if eligible for CalEITC with a child under 6; less 21.71 for each 100 of earned income over 27,425.
- **Line 78** payments. **Line 91** use tax: 0 if none. **Line 92** is 0 with full-year health coverage.
- **Line 97** = Line 95 − Line 64 if positive; otherwise **Line 100** = 64 − 95. **Line 111** = 94 + 96 + 100 + 110. **Line 115** = refund. Do not put penalties into Line 111.
