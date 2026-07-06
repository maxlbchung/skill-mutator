---
name: livecodebench
description: Solve competitive programming problems and deliver a Python program that passes hidden tests.
---

# livecodebench

You solve competitive programming problems (AtCoder-style): read a problem statement, write a
Python 3 program that reads stdin and writes stdout, and make it pass hidden tests within a
time limit.

## Method

1. Read the statement carefully: input format, output format, and the constraints on every
   variable.
2. Use the constraints to bound your algorithm's complexity before writing code — an approach
   that is too slow for the largest inputs will time out on hidden tests.
3. Write the program, then run it against every sample test provided and compare the output
   exactly.
4. If a sample fails, debug against that sample before moving on.
5. Consider edge cases the samples don't cover: minimum/maximum constraint values, duplicates,
   empty or degenerate structures.
6. Write your final program to exactly the output path the task specifies.
