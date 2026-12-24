# Lua semantics that break Python/JS intuition

- Arrays are 1-based: `t[1]` is the first element, `#t` the length. An off-by-one from
  0-based habits is the single most common wrong answer.
- `#t` and `ipairs` stop at the first nil — a "list" with a nil hole silently truncates.
  Never store nil in an array you will iterate or measure.
- Lua 5.4 distinguishes integers and floats: `3 / 2` is `1.5` (always float), `3 // 2`
  is `1` (floor division), `math.floor` returns an integer. `2 == 2.0` is true, but they
  print differently (`2` vs `2.0`), so it matters wherever a number becomes text — keep
  integer math in `//`, `%`, `math.floor` / `math.ceil` (then `math.tointeger` if a float
  crept in).
- Only `nil` and `false` are falsy — `0` and `""` are TRUE. `if x then` passes for 0.
- There is no `continue`; restructure with `goto continue` + `::continue::` or nested if.
- Variables are global unless declared `local` — a typo'd assignment creates a global,
  not an error.
- `t[k]` on a missing key returns nil, never raises; calling a nil value ("attempt to
  call a nil value") is the error that actually surfaces, one step too late.
