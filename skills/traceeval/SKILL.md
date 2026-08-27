---
name: traceeval
description: Predict a program's runtime behavior — which calls actually execute — by tracing it mentally from its entry point instead of reading it as static text.
---

# traceeval

To know what a program *does* (not what it contains), execute it in your head from the
top, the way the runtime would:

- Follow only the path control flow actually takes: skip dead branches, stop at early
  returns, respect the truth of each condition with the concrete values in play.
- A call site in the source is not a call at runtime — code inside an unentered `if`,
  an uncalled function, or after an exception never runs; conversely one loop can fire
  the same call many times (still one fact: it ran).
- Mind implicit execution: decorators run at definition time, class bodies run at import
  time, default-argument expressions evaluate once at `def`, comprehensions and
  generator expressions execute in their own frame, and constructing an object runs its
  constructor (and the parent's, if delegated).
- Lazy things don't run until forced: a generator body executes only when iterated, a
  callback only when its trigger fires, a returned closure only when called.
- Attribute and method lookups can execute code too (properties, `__getattr__`,
  getters) — check before assuming an access is free.

When the answer must be complete, walk the program twice: once forward from the entry
point collecting what runs, once over the declared functions asking "who would ever call
this?" — the second pass catches forgotten helpers and catches over-claims.
