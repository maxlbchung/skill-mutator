# Racket semantics that break mainstream intuition

- Exact vs inexact numbers: `(/ 3 2)` is the exact rational `3/2`, not `1.5`; mixing in
  one float makes the whole result inexact. Use `(quotient a b)` / `(remainder a b)` /
  `(modulo a b)` for integer division (remainder truncates toward zero, modulo follows
  the divisor's sign), `exact->inexact` when a float is genuinely wanted.
- Only `#f` is false — `0`, `""`, and `'()` are all TRUE. Test emptiness with `null?`
  or `empty?`, never by truthiness.
- Equality is three-way: `=` for numbers only (errors on non-numbers), `eq?` identity,
  `equal?` deep structural — default to `equal?` for anything non-numeric.
- `if` demands both branches; use `when`/`unless`/`cond` for one-armed logic. `cond`
  arms need `[test expr]` brackets and `else` (not `#t`) as the catch-all.
- Definitions inside a function body must precede expressions; prefer `let`/`let*` or a
  named let for loop-style accumulation. There is no return statement — the last
  expression IS the value, and early exit is a restructure, not a keyword.
- Recursion is the loop: a named let `(let loop ([i 0] [acc '()]) ... (loop (+ i 1) ...))`
  is the idiomatic while. Racket has real tail calls — deep recursion on list length is
  fine when the call is in tail position.
- Strings and characters differ: `#\a` is a char, `"a"` a string; `string-ref` returns a
  char, and char arithmetic goes through `char->integer`.
