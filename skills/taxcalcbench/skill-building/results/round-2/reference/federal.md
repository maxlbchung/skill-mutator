# Federal Form 1040, tax year 2025

## Rental and passive rules (Schedule E, Line 8)

- **Real estate professional with material participation**: rental loss is nonpassive and fully deductible.
- Otherwise rental losses are passive: they offset passive income first, then up to 25,000 of other income with active participation, reduced by 50% of MAGI over 100,000 (0 at 150,000). **MFS living with the spouse: 0.**
- **Self-rental with net income is nonpassive** (it cannot absorb passive losses); a self-rental loss is passive. Treat each property separately.
- **Passive royalty**: a net loss is suspended; net income can absorb passive losses. Disallowed losses carry forward and do not touch AGI.

## Deductions

- **Line 12e standard**: 15,750 single/MFS; 31,500 MFJ/QSS; 23,625 HOH. Add for each 65+ or blind box: 2,000 (single/HOH) or 1,600 (married/QSS).
- **Itemized**: medical over 7.5% of AGI; state and local taxes up to 40,000 (MFS 20,000; reduced by 30% of MAGI over 500,000, floor 10,000); mortgage interest; charity; investment interest up to net investment income. Use the larger, unless the data forces a choice.
- **Line 13a QBI**: 20% × (sum of qualified business income + REIT dividends, 1099-DIV box 5), limited to 20% × (taxable income before QBI − net capital gain − qualified dividends).
  - QBI = Schedule C profit − half SE tax, SE health and SE retirement, **netted with qualified rental income and rental losses actually allowed this year**. Suspended losses do not count.
  - Taxable income over 197,300 (MFJ 394,600): apply the W-2 wage/UBIA limit (greater of 50% of wages, or 25% + 2.5% UBIA), phased in over 50,000 (MFJ 100,000). This is where "W-2 wages paid" is used.
- **Line 13b**: senior deduction 6,000 for each 65+, less 6% of MAGI over 75,000 (MFJ 150,000); **not allowed for MFS**. Also qualified tips (max 25,000) and overtime premium (max 12,500; MFJ 25,000), each less 100 per 1,000 of MAGI over 150,000 (MFJ 300,000); car-loan interest on qualifying new US-assembled vehicles (max 10,000, less 200 per 1,000 over 100,000; MFJ 200,000).

## Line 16 tax

Under 100,000 of income taxed at ordinary rates, use the table: tax on `floor(TI/50)*50 + 25`.

| Rate | Single over | MFS over | MFJ/QSS over | HOH over |
|---|---|---|---|---|
| 10% | 0 | 0 | 0 | 0 |
| 12% | 11,925 | 11,925 | 23,850 | 17,000 |
| 22% | 48,475 | 48,475 | 96,950 | 64,850 |
| 24% | 103,350 | 103,350 | 206,700 | 103,350 |
| 32% | 197,300 | 197,300 | 394,600 | 197,300 |
| 35% | 250,525 | 250,525 | 501,050 | 250,500 |
| 37% | 626,350 | 375,800 | 751,600 | 626,350 |

**With qualified dividends or net long-term gain, use the preferential rates**: ordinary part = TI − (qualified dividends + net LTCG in excess of net short-term loss). Stack the gain on top: 0% up to 48,350 single/MFS, 96,700 MFJ, 64,750 HOH; 15% up to 533,400 single, 300,000 MFS, 600,050 MFJ, 566,700 HOH; 20% above. Take the smaller of this or the regular tax.

**AMT** (Line 17): exemption 88,100 single/HOH, 137,000 MFJ, 68,500 MFS, less 25% of AMTI over 626,350 (MFJ 1,252,700); 26% to 239,100 (MFS 119,550), then 28%. Check it for ISO exercises or large SALT. Line 17 also includes excess advance premium credit to repay.

## Credits

- **Line 19**: 2,200 per child under 17 with an SSN + 500 per other dependent, less 50 for each 1,000 (or part) of MAGI over 200,000 (MFJ 400,000); limited to tax.
- **Line 28 ACTC**: min(unused child credit, 1,700 per child, 15% × (earned income − 2,500)).
- **Child care** (Schedule 3): expenses max 3,000 or 6,000, also limited to the lower earner's income, × 35% at AGI ≤ 15,000, less 1% per 2,000 or part above, minimum 20%. Nonrefundable. Not for MFS.
- **Education**: AOTC = 100% of the first 2,000 + 25% of the next 2,000 (40% refundable, Line 29); LLC = 20% of up to 10,000. Both phase out over 80,000–90,000 (MFJ 160,000–180,000); not for MFS.
- **Line 27a EIC**: see the table in SKILL.md.

## Line 23 other taxes

- SE tax (SKILL.md).
- **Additional Medicare tax**: 0.9% × (W-2 box 5 wages + net SE × 0.9235 − threshold), threshold 200,000 single/HOH, 250,000 MFJ, 125,000 MFS.
- **NIIT**: 3.8% × min(net investment income, MAGI − the same threshold; HOH 200,000). Net investment income = interest, dividends, gains and passive rents/royalties; it excludes nonpassive business, self-rental and real-estate-professional income. Subtract entered Form 8960 deductions: investment interest, state income tax and "additional modifications".

## Payments

- **Line 25a** W-2 box 2; **25b** 1099 and SSA-1099 withholding; **25c** excess Medicare withholding: box 6 − 1.45% × box 5, if positive.
- **Line 26** federal estimated payments + prior-year overpayment applied. **Line 38** 0 unless a penalty is given; do not add it to Line 37.
