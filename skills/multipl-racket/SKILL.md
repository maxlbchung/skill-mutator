---
name: multipl-racket
description: Implement correct, idiomatic Racket functions from documented specs. Routes to per-topic reference files — open only the one the current problem needs.
---

# multipl-racket

Implement the function exactly as specified, then trace every worked example in the spec
by hand against your code before delivering. Racket errors at compile time for unbound
names and arity mistakes — a definition that doesn't compile scores nothing, so close
every paren and finish every branch before anything else.

Knowledge lives in sibling files, split by concern so a task only pays for what it
touches. Open a reference when the problem at hand matches its line below; skip the rest:

- `references/pitfalls.md` — Racket semantics that differ from mainstream-language
  expectations (numbers, booleans, equality, recursion style). Read when anything
  involves arithmetic, comparisons, or non-trivial control flow.
- `references/stdlib.md` — the list/string/hash functions that exist, iteration forms,
  and their sharp edges. Read when transforming lists or strings.
