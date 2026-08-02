# Racket stdlib (#lang racket): what exists, sharp edges

Lists (immutable; everything returns a new list):
- `map filter foldl foldr` — note foldl's argument order `(foldl f init lst)` with f
  taking `(element acc)`; `for/list`, `for/sum`, `for/and`, `for/or` comprehensions with
  `(in-range n)`, `(in-list lst)`, `(in-string s)` are often clearer.
- `(sort lst <)` — pass the comparator explicitly (`string<?` for strings); stable.
  `(sort lst < #:key f)` sorts by a projection.
- `first/rest` (or `car/cdr`), `length`, `reverse`, `append`, `list-ref` (0-based!),
  `member`, `assoc`, `remove`, `take`, `drop`, `last`, `index-of`, `range`, `argmax`,
  `argmin`, `count`, `filter-map`, `remove-duplicates` all exist — reach for them before
  hand-rolling.
- Nested access errors loudly: `(car '())` raises; guard with `null?` first.

Strings (immutable):
- `string-length`, `substring` (0-based, end EXCLUSIVE), `string-append`,
  `string-upcase/downcase`, `string-split` (default splits on whitespace; pass a
  separator string otherwise), `string-join`, `string-contains?`, `string->number`
  (returns #f on failure — a built-in parse test), `number->string`, `string->list` /
  `list->string` for per-char work, `string` builds one from chars.
- Comparisons are their own functions: `string=?`, `string<?`, `char=?`,
  `char-alphabetic?`, `char-numeric?`.

Hashes:
- `(hash k v ...)` immutable literal; `hash-ref` takes an optional default — without it
  a missing key raises; `hash-set` returns a NEW hash; `hash-count`, `hash-keys`,
  `in-hash` for iteration. `(make-hash)` + `hash-set!` is the mutable variant.
