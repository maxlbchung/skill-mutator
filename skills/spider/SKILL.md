---
name: spider
description: Translate a natural-language question about a relational database into a single correct SQL query, grounded in the schema and data you are given.
---

# spider

## Method

1. Ground every table and column name in the actual schema before writing a clause —
   never invent one. When the question's wording doesn't match a name, map it to the
   closest real column, and join tables through their DECLARED foreign keys, not guessed
   key names.
2. Match literal values to the data as stored. Before putting a string or number in a
   WHERE/HAVING clause, check the sample rows for its exact spelling, casing, and units —
   the phrasing in the question is often not how the value is stored.
3. Translate the question's shape deliberately: superlatives and "top/least/highest" are
   ORDER BY + LIMIT or a MIN/MAX subquery; "per/each/for every" is GROUP BY, and every
   selected non-aggregated column must appear in the GROUP BY. Decide DISTINCT on purpose,
   and watch for NULLs that would distort a filter or a COUNT.
4. Return exactly what was asked — the columns named, in the granularity named, and no
   extras; add an ORDER BY only when the question calls for one.
5. Before finishing, trace the query back against the schema and the sample rows: confirm
   every name resolves, each join follows a real key relationship, and the result rows are
   the ones the question describes. Any name that doesn't resolve means the query is wrong.
