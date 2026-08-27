---
name: dscodebench
description: Implementing data-science functions in Python (numpy/pandas/scipy/sklearn ecosystems) precisely to a written specification.
---

# dscodebench

Guidance for implementing a specified data-science function correctly on the first try.

- Follow the spec literally, in its stated order. When a description walks through the
  logic step by step, mirror those steps — a mathematically equivalent shortcut can
  differ in dtype, rounding, tie-breaking, or edge-case behavior and produce
  almost-right values.
- Match output types exactly, not just values: ndarray vs list vs scalar, DataFrame vs
  Series, dtype and shape, index/column names and order. A correct number in the wrong
  container is a wrong answer.
- Respect defaults the spec implies: if it names a library API, call that API rather
  than re-deriving the math, and keep its default parameters unless the spec overrides
  them.
- Probe edge cases the input description permits before finishing: empty or
  single-element inputs, NaN, zero variance, non-square or 1-row shapes, mixed dtypes.
- Test your implementation against any worked example in the spec before delivering,
  and make sure the module imports cleanly with no side effects.
