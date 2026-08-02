---
name: multipl-lua
description: Implement correct, idiomatic Lua 5.4 functions from documented specs. Routes to per-topic reference files — open only the one the current problem needs.
---

# multipl-lua

Implement the function exactly as specified, then trace every worked example in the spec
by hand against your code before delivering — Lua fails silently (nil propagation, no
type errors on missing fields), so a mental run is the cheapest bug-catcher available.

Knowledge lives in sibling files, split by concern so a task only pays for what it
touches. Open a reference when the problem at hand matches its line below; skip the rest:

- `references/pitfalls.md` — Lua semantics that differ from Python/JS expectations
  (indexing, numbers, nil, truthiness). Read when anything involves indexes, arithmetic,
  or table iteration.
- `references/stdlib.md` — the string/table/math functions that exist, the ones that
  don't, and their sharp edges. Read when manipulating strings or sorting/aggregating
  tables.
