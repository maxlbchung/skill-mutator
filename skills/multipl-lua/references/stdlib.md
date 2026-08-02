# Lua stdlib: what exists, what doesn't, sharp edges

Strings (immutable; methods via `s:method()` sugar):
- `string.sub(s, i, j)` — 1-based, INCLUSIVE both ends; negative indexes count from the
  end (`s:sub(-3)` = last three chars).
- Patterns are NOT regex: `%a %d %s %w` classes, `%` escapes magic chars (`%.` for a
  literal dot), no alternation `|`, no `{n,m}` repetition. `string.find/match/gmatch/gsub`
  all use them; pass `plain=true` to `find` (4th arg) for literal search.
- `string.format` is C-style printf; `..` concatenates (numbers coerce, nil errors).
- No split builtin — write `for piece in s:gmatch("[^sep]+")`.

Tables:
- `table.sort(t, cmp)` — cmp must be a STRICT less-than; `<=` semantics crash with
  "invalid order function". Sort is in-place and not stable.
- `table.insert(t, v)` appends; `table.insert(t, i, v)` shifts; `table.remove(t, i)`
  returns the removed element. `table.concat(t, sep)` joins an array of strings/numbers.
- No table equality, keys, values, or copy builtins — write the loop.
- `pairs` order is unspecified; use numeric `for i = 1, #t` when order matters.

Math:
- `math.max/min` take varargs, not a table — spread with `table.unpack(t)`.
- `math.huge`, `math.abs`, `math.floor/ceil`, `math.fmod`; `math.type(x)` tells
  "integer" from "float".
- Integer overflow wraps; float formatting of integral values prints `.0` — see
  pitfalls.md on keeping integer results integral.
