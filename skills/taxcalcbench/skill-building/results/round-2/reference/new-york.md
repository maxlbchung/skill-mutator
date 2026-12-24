# New York IT-201, tax year 2025

## Income and deductions

- Lines 1–19 repeat the federal amounts.
- **Line 21**: every W-2 box 14 amount whose code starts with 414 (414(h), 414H, 414HSUB), for public employees. Add it even if the code looks unfamiliar.
- **Line 23**: W-2 box 14 amounts marked IRC 125 (NYC flexible benefits); alimony received under post-2018 agreements.
- **Line 27** taxable Social Security. **Line 25** state refund in AGI. **Line 28** US bond interest. **Line 26** NYS, local and federal government pensions. **Line 29** up to 20,000 of other pension/IRA income if age 59½+.
- **Line 31**: **alimony paid under a post-2018 agreement** (not deductible federally, but subtracted here). Unemployment stays taxable.
- **Line 34** standard: single 8,000 (3,100 if claimable as a dependent); MFJ/QSS 16,050; MFS 8,000; HOH 11,200.
- **Line 36**: 1,000 per dependent (not the taxpayer or spouse). Lines 35 and 37 are not below 0.

## Line 39 state tax

If taxable income < 65,000, first set it to `floor(TI/50)*50 + 25` (the tax table).

| Rate | Single/MFS over | MFJ/QSS over | HOH over |
|---|---|---|---|
| 4% | 0 | 0 | 0 |
| 4.5% | 8,500 | 17,150 | 12,800 |
| 5.25% | 11,700 | 23,600 | 17,650 |
| 5.5% | 13,900 | 27,900 | 20,900 |
| 6% | 80,650 | 161,550 | 107,650 |
| 6.85% | 215,400 | 323,200 | 269,300 |
| 9.65% | 1,077,550 | 2,155,350 | 1,616,450 |

If NY AGI > 107,650, add a recapture to the schedule tax S:
- Taxable income ≤ 161,550 MFJ, 215,400 single/MFS, or 269,300 HOH: tax = S + (flat − S) × min(1, (NYAGI − 107,650)/50,000), where flat = 5.5% (MFJ) or 6% (others) × taxable income.
- Above that: tax = S + base + increment × min(1, (NYAGI − threshold)/50,000). MFJ to 323,200: threshold 161,550, base 333, increment 807. MFJ above: 323,200, 1,140, 2,747. Single: 215,400, 568, 1,831. HOH: 269,300, 787, 2,289.

## Line 40 household credit (by federal AGI; not if claimable as a dependent)

Show the full table amount on Lines 40 and 43 even if tax is 0; Line 44 is not below 0.

- **Single**: ≤5,000: 75; ≤6,000: 60; ≤7,000: 50; ≤20,000: 45; ≤25,000: 40; ≤28,000: 20; above: 0.
- **HOH, MFJ, QSS**: first person + amount for each additional person (n = taxpayer + spouse if MFJ + dependents): ≤5,000: 90+15; ≤6,000: 75+15; ≤7,000: 65+15; ≤20,000: 60+15; ≤22,000: 60+10; ≤25,000: 50+10; ≤28,000: 40+5; ≤32,000: 20+5; above: 0.
- **MFS**: half of that table, using both spouses' combined AGI.

## New York City (only if a NYC resident)

- **Line 47** = Line 38. **Line 47a** (same $50 midpoint rule under 65,000): 3.078%; 3.762% over 12,000 (MFJ 21,600; HOH 14,400); 3.819% over 25,000 (45,000; 30,000); 3.876% over 50,000 (90,000; 60,000).
- **Line 48 NYC household credit**: single ≤10,000: 15; ≤12,500: 10. HOH/MFJ, per person n: ≤15,000: 30; ≤17,500: 25; ≤20,000: 15; ≤22,500: 10.
- **Line 69** school tax credit: 63 (MFJ/QSS 125) if income ≤ 250,000. It applies even with no income.
- **Line 69a**: 0.171% of city taxable income up to 12,000 (MFJ 21,600; HOH 14,400), then 21 (37; 25) + 0.228% of the excess.
- **Line 70 NYC EIC** = federal EIC × rate by NY AGI: <5,000 .30; <7,500 .30 − .00002(NYAGI − 4,999); <15,000 .25; <17,500 .25 − .00002(NYAGI − 14,999); <20,000 .20; <22,500 .20 − .00002(NYAGI − 19,999); <40,000 .15; <42,500 .15 − .00002(NYAGI − 39,999); above .10.
- MCTMT (Line 54) is 0 unless net SE earnings exceed 50,000 in the zone.

## Refundable state credits

- **Line 63 Empire State child credit**: 1,000 per child under 4; 330 per child aged 4–16; less 16.50 for each full 1,000 of federal AGI over 75,000 (MFJ 110,000; MFS 55,000).
- **Line 65 NYS EIC** = 30% × federal EIC − **min(Line 39 tax, Line 40 household credit)**, not below 0. A childless filer's EIC is often wiped out by the household credit.
- **Line 64 child care**: expenses for children under 13 or disabled dependents (max 3,000 for one, 6,000 two, 7,500 three, 8,500 four, 9,000 five+; also limited to earned income) × federal rate (.35 at AGI ≤ 15,000, less .01 per 2,000 or part above, minimum .20) × NY factor by NY AGI (≤25,000: 1.10; falling evenly to 1.00 at 40,000; 1.00 to 50,000; 0.60 for 65,000–150,000; 0.20 above).
  - NYC resident with federal AGI ≤ 25,000 and a child under 4: add state credit × (under-4 expenses / total expenses) × 0.75 (falls to 0 at 30,000).
- **Line 67 real property tax credit (IT-214)**: requires household gross income H ≤ 18,000 (H = federal AGI + the Line 20–23 additions + nontaxable Social Security), six months in the same home, and not claimable as a dependent.
  1. Renters: adjusted rent = rent × 1.00; × .85 if it includes heat (or heat and gas); × .80 with heat, gas and electricity; × .75 with furnishings too; × .50 with board too. If the monthly average is over 450, stop: 0.
  2. T = 25% × adjusted rent (homeowners: property taxes paid).
  3. L = H × 3.5% (≤3,000), 4% (≤5,000), 4.5% (≤7,000), 5% (≤9,000), 5.5% (≤11,000), 6% (≤14,000), 6.5% (≤18,000).
  4. If L ≥ T, 0. Otherwise the credit is the smaller of 50% × (T − L) and this maximum by H: under 65: 75 (≤5,000), 70 (≤9,000), 60 (≤14,000), 50 (≤18,000). Age 65+: 375, 330, 300, 260, 230, 200, 150 for the seven bands in step 3.

## Payments

- **Line 62** = state tax after credits + city taxes + use tax (Line 59, if given) + contributions.
- **Lines 72/73/74**: state, NYC and Yonkers withholding (W-2 boxes 17 and 19). **Line 76** = all of Lines 63–75. **Line 77** = 76 − 62 if positive; **Line 78** the same unless applied forward; otherwise **Line 80** = 62 − 76.
