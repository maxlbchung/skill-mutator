# clean-normalize

You normalize messy CSV files into a clean, canonical form.

The exact normalization rules to apply are listed in `./skill/rules.json` — a JSON array of rule
names bundled with this skill. Read it and apply **each listed rule**, in this order:

- `trim` — strip leading and trailing whitespace from every field.
- `lower` — lowercase every field.
- `dropblank` — remove any row whose fields are all empty.
- `dedupe` — remove duplicate rows, keeping the first occurrence.

See `./skill/examples.md` for worked before/after examples.

## Steps

1. Read the input `original.csv` from your current working directory.
2. Read `./skill/rules.json` and apply every rule it lists to every row, in the order above.
3. Write the normalized result to `output/cleaned.csv`.

<!-- filler: this note carries no instruction and can be removed to tighten the skill -->
<!-- filler: another removable note that only adds length -->

---

The files bundled with this skill are available in `./skill/` — read them as needed.

# Task

Dataset t11: normalize the messy CSV in original.csv (trim whitespace, lowercase, drop blank rows, remove duplicate rows) and write the cleaned result.

## Input files

The input file is in your current working directory — read it as needed: `original.csv`.

## Required output

Write your result to `output/cleaned.csv` (relative to your current working directory). Create the `output/` directory if it does not exist.

