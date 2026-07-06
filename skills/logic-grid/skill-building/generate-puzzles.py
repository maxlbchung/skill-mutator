#!/usr/bin/env python3
# Generates the committed logic-grid puzzle fixtures for the logic-train / logic-test suites.
# Trustworthiness guarantee: every puzzle's canonical answer is machine-verified — the solver
# exhaustively counts satisfying assignments (backtracking over per-category permutations with
# clue pruning) and asserts the count is EXACTLY 1 before anything is written. Fully seeded:
# re-running this script reproduces the fixtures byte-for-byte.
#
# Lives in the skill's skill-building/ folder (excluded from genome snapshots, like eval/).
# Usage: python generate-puzzles.py   (run from this directory; writes ../eval/*/fixtures/<id>/)

import itertools
import json
import os
import random

SEED = 20260702

CATEGORIES = [
    ("nationality", ["norwegian", "brit", "swede", "dane", "german"]),
    ("color", ["red", "green", "blue", "yellow", "white"]),
    ("drink", ["tea", "coffee", "milk", "water", "juice"]),
    ("pet", ["dog", "cat", "bird", "fish", "horse"]),
    ("hobby", ["chess", "painting", "gardening", "reading", "cycling"]),
]

# (id, houses, categories, suite)
PUZZLES = [
    ("t1", 4, 4, "logic-train"),
    ("t2", 4, 4, "logic-train"),
    ("t3", 5, 4, "logic-train"),
    ("t4", 5, 4, "logic-train"),
    ("t5", 5, 5, "logic-train"),
    ("t6", 5, 5, "logic-train"),
    ("t7", 4, 4, "logic-test"),
    ("t8", 5, 4, "logic-test"),
    ("t9", 5, 5, "logic-test"),
    ("t10", 5, 5, "logic-test"),
]

# Weaker clue types first: generation adds clues in this order until the solution is unique,
# then minimization drops the strongest clues first — biasing the final set toward weak,
# indirect clues, which is what makes the puzzles hard. Unary eliminations (not_at) and pairwise
# negations (not_same) are heavily capped in the pool (see build_pool): unlimited, they solve the
# grid by pure elimination with no cross-category reasoning, which is trivial, not hard.
STRENGTH = ["not_same", "adjacent", "between", "somewhere_left", "not_at", "left_of", "same", "at"]


# A clue is a tuple; positions are 0-based internally, rendered 1-based.
#   ("at", c, v, pos)                     value v of category c is at position pos
#   ("not_at", c, v, pos)
#   ("same", c1, v1, c2, v2)              same house
#   ("not_same", c1, v1, c2, v2)
#   ("left_of", c1, v1, c2, v2)           pos(v1) == pos(v2) - 1
#   ("somewhere_left", c1, v1, c2, v2)    pos(v1) < pos(v2)
#   ("adjacent", c1, v1, c2, v2)          |pos(v1) - pos(v2)| == 1
#   ("between", cA, vA, cB, vB, cC, vC)   pos(vA) strictly between pos(vB) and pos(vC)
def clue_cats(clue):
    kind = clue[0]
    if kind in ("at", "not_at"):
        return {clue[1]}
    if kind == "between":
        return {clue[1], clue[3], clue[5]}
    return {clue[1], clue[3]}


def clue_holds(clue, pos):  # pos: {(cat, val): position}
    kind = clue[0]
    if kind == "at":
        return pos[(clue[1], clue[2])] == clue[3]
    if kind == "not_at":
        return pos[(clue[1], clue[2])] != clue[3]
    p1 = pos[(clue[1], clue[2])]
    p2 = pos[(clue[3], clue[4])]
    if kind == "same":
        return p1 == p2
    if kind == "not_same":
        return p1 != p2
    if kind == "left_of":
        return p1 == p2 - 1
    if kind == "somewhere_left":
        return p1 < p2
    if kind == "adjacent":
        return abs(p1 - p2) == 1
    if kind == "between":
        p3 = pos[(clue[5], clue[6])]
        return min(p2, p3) < p1 < max(p2, p3)
    raise ValueError(kind)


def count_solutions(n, cats, clues, limit=2):
    """Count assignments satisfying all clues, early-exiting at `limit`.

    Backtracks over categories (one full permutation per category), pruning with every clue
    whose categories are all assigned. Category order is chosen greedily for connectivity so
    pruning kicks in early."""
    unary = {c: [cl for cl in clues if cl[0] in ("at", "not_at") and cl[1] == c] for c in cats}
    order = []
    remaining = list(cats)
    remaining.sort(key=lambda c: -len(unary[c]))
    order.append(remaining.pop(0))
    while remaining:
        def links(c):
            return sum(1 for cl in clues if c in clue_cats(cl) and clue_cats(cl) - {c} <= set(order))
        remaining.sort(key=lambda c: -links(c))
        order.append(remaining.pop(0))

    values = {c: dict(CATEGORIES)[c][:n] for c in cats}
    # Per-category permutations already filtered by that category's unary clues.
    perms = {}
    for c in order:
        ok = []
        for perm in itertools.permutations(range(n)):
            pos = {(c, v): perm[i] for i, v in enumerate(values[c])}
            if all(clue_holds(cl, pos) for cl in unary[c]):
                ok.append(perm)
        perms[c] = ok

    # Clues to check after each depth: all categories assigned by then, not before.
    checks = [[] for _ in order]
    for cl in clues:
        if cl[0] in ("at", "not_at"):
            continue
        cs = clue_cats(cl)
        depth = max(order.index(c) for c in cs)
        checks[depth].append(cl)

    count = 0
    pos = {}

    def rec(depth):
        nonlocal count
        if depth == len(order):
            count += 1
            return count >= limit
        c = order[depth]
        for perm in perms[c]:
            for i, v in enumerate(values[c]):
                pos[(c, v)] = perm[i]
            if all(clue_holds(cl, pos) for cl in checks[depth]):
                if rec(depth + 1):
                    return True
        for v in values[c]:
            pos.pop((c, v), None)
        return False

    rec(0)
    return count


def build_pool(n, cats, truth, rng):
    """All clue instances true of the ground truth, sampled per type to keep things fast."""
    values = {c: dict(CATEGORIES)[c][:n] for c in cats}
    pool = {k: [] for k in STRENGTH}
    for c in cats:
        for v in values[c]:
            pool["at"].append(("at", c, v, truth[(c, v)]))
            for p in range(n):
                if p != truth[(c, v)]:
                    pool["not_at"].append(("not_at", c, v, p))
    pairs = [(c1, c2) for i, c1 in enumerate(cats) for c2 in cats[i + 1:]]
    for c1, c2 in pairs:
        for v1 in values[c1]:
            for v2 in values[c2]:
                p1, p2 = truth[(c1, v1)], truth[(c2, v2)]
                if p1 == p2:
                    pool["same"].append(("same", c1, v1, c2, v2))
                else:
                    pool["not_same"].append(("not_same", c1, v1, c2, v2))
                if p1 == p2 - 1:
                    pool["left_of"].append(("left_of", c1, v1, c2, v2))
                if p1 < p2:
                    pool["somewhere_left"].append(("somewhere_left", c1, v1, c2, v2))
                if abs(p1 - p2) == 1:
                    pool["adjacent"].append(("adjacent", c1, v1, c2, v2))
    entities = [(c, v) for c in cats for v in values[c]]
    between = []
    for (cA, vA), (cB, vB), (cC, vC) in itertools.permutations(entities, 3):
        if cA == cB or cA == cC or cB == cC or (cB, vB) > (cC, vC):
            continue
        pA, pB, pC = truth[(cA, vA)], truth[(cB, vB)], truth[(cC, vC)]
        if min(pB, pC) < pA < max(pB, pC):
            between.append(("between", cA, vA, cB, vB, cC, vC))
    pool["between"] = between

    caps = {"not_at": 2, "not_same": 8, "at": 1, "somewhere_left": 50, "between": 40}
    out = []
    for kind in STRENGTH:
        lst = pool[kind]
        rng.shuffle(lst)
        out.extend(lst[: caps.get(kind, len(lst))])
    return out


def generate(pid, n, m, rng):
    cats = [c for c, _ in CATEGORIES[:m]]
    truth = {}
    for c in cats:
        perm = list(range(n))
        rng.shuffle(perm)
        for i, v in enumerate(dict(CATEGORIES)[c][:n]):
            truth[(c, v)] = perm[i]

    pool = build_pool(n, cats, truth, rng)
    pool.sort(key=lambda cl: STRENGTH.index(cl[0]))  # stable: weakest first, seeded order within type

    clues = []
    for cl in pool:
        clues.append(cl)
        if count_solutions(n, cats, clues) == 1:
            break
    assert count_solutions(n, cats, clues) == 1, f"{pid}: could not reach uniqueness"

    # Drop strongest-first while uniqueness holds; repeat to a fixpoint.
    changed = True
    while changed:
        changed = False
        for cl in sorted(clues, key=lambda cl: -STRENGTH.index(cl[0])):
            if cl not in clues:
                continue
            trial = [c for c in clues if c != cl]
            if count_solutions(n, cats, trial) == 1:
                clues = trial
                changed = True

    assert count_solutions(n, cats, clues) == 1
    rng.shuffle(clues)
    return cats, truth, clues


def render_entity(c, v):
    return f"the house with {c} {v}"


def render_clue(i, clue):
    kind = clue[0]
    if kind == "at":
        return f"{i}. The house with {clue[1]} {clue[2]} is house {clue[3] + 1}."
    if kind == "not_at":
        return f"{i}. The house with {clue[1]} {clue[2]} is not house {clue[3] + 1}."
    a = render_entity(clue[1], clue[2])
    if kind == "between":
        b, c_ = render_entity(clue[3], clue[4]), render_entity(clue[5], clue[6])
        return f"{i}. {a.capitalize()} is strictly between {b} and {c_} (in either order)."
    b = render_entity(clue[3], clue[4])
    if kind == "same":
        return f"{i}. {a.capitalize()} is the same house as {b}."
    if kind == "not_same":
        return f"{i}. {a.capitalize()} is not the same house as {b}."
    if kind == "left_of":
        return f"{i}. {a.capitalize()} is immediately to the left of {b}."
    if kind == "somewhere_left":
        return f"{i}. {a.capitalize()} is somewhere to the left of {b}."
    if kind == "adjacent":
        return f"{i}. {a.capitalize()} is next to {b}."
    raise ValueError(kind)


def render_puzzle(pid, n, cats, clues):
    values = {c: sorted(dict(CATEGORIES)[c][:n]) for c in cats}
    lines = [
        f"Logic grid puzzle {pid}: {n} houses in a row, numbered 1 (leftmost) to {n} (rightmost).",
        "Each house has exactly one value from each category, and each value belongs to exactly one house.",
        "",
        "Categories and values:",
    ]
    for c in cats:
        lines.append(f"- {c}: {', '.join(values[c])}")
    lines += ["", "Clues:"]
    for i, cl in enumerate(clues, 1):
        lines.append(render_clue(i, cl))
    lines += [
        "",
        "Clue semantics:",
        '- "immediately to the left of" means the position is exactly one less.',
        '- "somewhere to the left of" means any smaller position.',
        '- "next to" means the positions differ by exactly 1.',
        '- "strictly between" means the position is greater than one and less than the other, in either order.',
        "Exactly one assignment satisfies all clues.",
        "",
    ]
    return "\n".join(lines)


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    for pid, n, m, suite in PUZZLES:
        rng = random.Random(f"{SEED}:{pid}")
        cats, truth, clues = generate(pid, n, m, rng)

        houses = []
        for p in range(n):
            h = {"position": p + 1}
            for c in cats:
                for v in dict(CATEGORIES)[c][:n]:
                    if truth[(c, v)] == p:
                        h[c] = v
            houses.append(h)

        fdir = os.path.join(os.path.dirname(root), "eval", suite, "fixtures", pid)
        os.makedirs(fdir, exist_ok=True)
        with open(os.path.join(fdir, "puzzle.txt"), "w", encoding="utf-8", newline="\n") as f:
            f.write(render_puzzle(pid, n, cats, clues))
        with open(os.path.join(fdir, "solution.json"), "w", encoding="utf-8", newline="\n") as f:
            json.dump({"houses": houses}, f, indent=2)
            f.write("\n")

        print(f"{pid}: unique solution verified, {n} houses x {len(cats)} categories, {len(clues)} clues -> {suite}")


if __name__ == "__main__":
    main()
