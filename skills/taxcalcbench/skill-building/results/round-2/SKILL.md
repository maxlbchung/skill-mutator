---
name: tax-return
description: Computing a US federal or state individual income tax return from taxpayer documents.
---

# Income tax returns

## Procedure

1. **Read everything in one command.** `cat` the one reference file for the form you must output, and dump every PDF compactly (REFERENCE_FILE is chosen from the list below):
   `cat REFERENCE_FILE; for f in *.pdf; do echo "== $f"; pdftotext -layout "$f" - | grep -v '^\s*$' | sed 's/   */  /g'; done`
   - Federal Form 1040 → `./skill/reference/federal.md`
   - Illinois IL-1040 → `./skill/reference/illinois.md`
   - New York IT-201 → `./skill/reference/new-york.md`
   - California Form 540 → `./skill/reference/california.md`
   - Virginia Form 760 → `./skill/reference/virginia.md`
   - A state task that also has rentals, passive losses, itemized deductions, or tips/overtime: read `./skill/reference/federal.md` too.
   - For any other state, use the same method: federal AGI, state additions/subtractions, deduction/exemptions, tax, nonrefundable credits, refundable credits.

   **More than 8 PDFs**: the output would be cut off. Split the loop into 2–3 calls sent together (W-2s and 1099-B/DIV/G; then the other 1099s and 1098s; then the prior-year 1040). Never trim a 1099 with `head`: its state boxes are at the bottom.

   The text layer holds all PDF values; do not hunt for AcroForm/XFA fields. If a box number is unclear, use `pdftotext -bbox` or render that one page once.
2. **List the nonzero inputs** (you have already read the data; do not echo it back). A prior-year 1040 supplies only identity, dependents, bank details and the blind/65+ checkboxes; never use its dollar amounts for the current year.
3. **Write ONE Python script** that computes every line and writes the output file. Put the numeric lines in variables and derive totals from them.
4. **Check once**, then finish: totals tie, refund and amount owed are not both nonzero, every template label is present. Do not write a long closing summary.

## Output format (a wrong label loses the whole line)

Each line is `Line N: <label copied exactly from the template> | <short explanation> | <amount>`. Never shorten it to `Line N | ...`. Keep explanations under 10 words. Amounts are plain whole dollars; round each line half-up. Do not leave a computed total blank.

## Federal AGI (needed for every return)

Federal AGI can be negative; do not floor it.

- **Wages**: W-2 box 1. State withholding is box 17 and local is box 19.
- **State withholding is on every form type, not only W-2s.** In the script, make one list with an entry (owner, state tax withheld) for each document, and sum it by owner: W-2 box 17, 1099-INT 17, DIV 16, B 16, G 11, MISC 16, NEC 5, K 8, R 14.
- **Interest** 1099-INT box 1 + box 3. **Dividends** 1099-DIV box 1a. **Box 2a capital gain distributions are separate income**: add them to capital gains even when they equal box 1a.
- **Capital gains**: proceeds − basis per 1099-B, plus box 2a, less carryovers. Net loss allowed is at most 3,000 (1,500 MFS).
- **Unemployment** 1099-G box 1. A state refund (box 2) is taxable only if the taxpayer itemized last year.
- **Schedule C**: receipts = cash receipts entered + every 1099-NEC, 1099-K and 1099-MISC tied to that business. Subtract expenses, with these rules:
  - Meals 50%. Vehicle: 0.70 × business miles, plus 100% of parking and tolls, plus vehicle interest and property tax × business miles / total miles. Count every vehicle listed.
  - Home office (simplified): 5 × min(business sq ft, 300), limited to the profit before it. It cannot create a loss.
  - A field such as "W-2 wages paid" or "UBIA" under a business is **QBI information, not an expense**. Only "wages expense" is deducted.
  - A loss is deductible when at risk and materially participating.
- **Rents and royalties** (Schedule E): 1099-MISC boxes 1 and 2 plus entered rentals. Loss limits are in `./skill/reference/federal.md`.
- **Taxable Social Security** (B = box 5 total; P = other income + tax-exempt interest + B/2 − adjustments other than student loan interest). Base/upper: 25,000/34,000; MFJ 32,000/44,000; MFS living with spouse 0/0.
  - P ≤ base: 0. P ≤ upper: min(B/2, (P−base)/2). Otherwise: min(0.85·B, 0.85·(P−upper) + min(B/2, (upper−base)/2)).
- **Adjustments**: half of SE tax; educator expenses max 300 each; early-withdrawal penalty (1099-INT box 2); deductible IRA/HSA; student loan interest max 2,500, phased out over MAGI 85,000–100,000 (MFJ 170,000–200,000; MFS none). Alimony paid counts only if the agreement is dated before 2019.
- **SE tax**: per person, net SE × 0.9235 (none if under 400): 2.9% + 12.4% of the part that fits under 176,100 − that person's W-2 boxes 3 and 7. Use box 3, not box 1. Half of SE tax = the **unrounded** SE tax / 2, rounded once (70.65 → 35, not 71/2 → 36).

## Federal EIC (state EICs are a percentage of it)

Compute it even when only the state form is output.

| Children | Rate | Max | Phase-out starts (MFJ) | Phase-out rate |
|---|---|---|---|---|
| 0 | 7.65% | 649 | 10,620 (17,730) | 7.65% |
| 1 | 34% | 4,328 | 23,350 (30,470) | 15.98% |
| 2 | 40% | 7,152 | 23,350 (30,470) | 21.06% |
| 3+ | 45% | 8,046 | 23,350 (30,470) | 21.06% |

- `f(x) = max(0, min(rate·m, Max) − phase·max(0, m − start))`, where `m = floor(x/50)*50 + 25`. This reproduces the IRS table.
- EIC = f(earned income). If AGI ≥ the phase-out start, EIC = min(f(earned), f(AGI)). Round to whole dollars.
- Earned income = wages + net SE profit or loss − half of SE tax.
- Qualifying child: under 19, or under 24 and a full-time student, or **any age if permanently disabled**; lived with the taxpayer more than half the year. Parents and aunts/uncles do not count.
- No children: the taxpayer (or spouse) must be 25–64. No EIC if investment income exceeds 11,950, or for MFS living with the spouse.
