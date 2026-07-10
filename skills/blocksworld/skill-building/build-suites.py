#!/usr/bin/env python3
# Build the bw-{train,val,test}-{lite,full} suites — a generated PlanBench-style Blocksworld
# task family (no external download).
#
#   python build-suites.py
#
# This replicates PlanBench's plan-generation task (Valmeekam et al., NeurIPS 2023,
# arXiv 2206.10498): the standard 4-operator STRIPS Blocksworld (pick-up, put-down, stack,
# unstack; one arm) rendered in PlanBench's natural-language template. Instances are GENERATED
# here rather than downloaded — like the clean-csv-lite skill — because (a) plan-generation
# grading needs only the initial state + goal (a self-contained simulator validates any plan;
# no reference/optimal plan, no VAL, no Fast Downward), (b) generation guarantees solvability
# (any two valid block configurations are mutually reachable) and exact difficulty control,
# and (c) fresh per-seed instances are contamination-proof. Published PlanBench baselines
# (GPT-4 ~34% on Blocksworld) are a reference point, not a directly comparable number.
#
# Determinism: each instance is a pure function of its integer seed (a fixed-seed
# random.Random — deterministic and reproducible, as clean-csv-lite does; the suitegen
# "no RNG" caution is about non-reproducible randomness, not seeded generators). Splits use
# DISJOINT seed ranges (train 100000+, val 200000+, test 300000+), so no instance appears in
# two splits — the synthetic analogue of PlanBench's held-out test set. Difficulty = block
# count (easy 3, medium 4-5, hard 6-7), quota'd mid-heavy within each split.
#
# Sizes honor the 2:1:7 train:val:test ratio at both scales: full 60/30/210, lite 6/3/21.
# lite is a nested subset (pick_evenly over the full ordered list), so lite scores predict
# full. Each generated goal is DISJOINT from its initial state (the initial state satisfies
# zero goal conditions), so the grader's goal_progress is 0 for an empty plan and measures
# only what the plan actually achieves.

import os
import random
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", ".claude", "skills", "benchmark-to-suite", "scripts"))
import suitegen  # noqa: E402

EVAL = os.path.normpath(os.path.join(HERE, "..", "eval"))
GRADER = os.path.join(HERE, "run-eval.py")

PALETTE = ["red", "blue", "orange", "yellow", "green", "white", "purple", "black"]

# Per-split difficulty quota (mid-heavy). Values are block counts; medium alternates 4/5,
# hard alternates 6/7. Full totals are 60/30/210 (2:1:7); lite is picked evenly from full.
FULL_QUOTA = {
    "train": {"easy": 15, "medium": 33, "hard": 12},   # 60
    "val":   {"easy": 8,  "medium": 16, "hard": 6},     # 30
    "test":  {"easy": 50, "medium": 115, "hard": 45},   # 210
}
LITE = {"train": 6, "val": 3, "test": 21}
SEED_BASE = {"train": 100000, "val": 200000, "test": 300000}

DOMAIN = """I am playing with a set of blocks where I need to arrange the blocks into stacks. Here are the actions I can do:

Pick up a block
Unstack a block from on top of another block
Put down a block
Stack a block on top of another block

I have the following restrictions on my actions:
I can only pick up or unstack one block at a time.
I can only pick up or unstack a block if my hand is empty.
I can only pick up a block if the block is on the table and the block is clear. A block is clear if the block has no other blocks on top of it and if the block is not picked up.
I can only unstack a block from on top of another block if the block I am unstacking was really on top of the other block.
I can only unstack a block from on top of another block if the block I am unstacking is clear.
Once I pick up or unstack a block, I am holding the block.
I can only put down a block that I am holding.
I can only stack a block on top of another block if I am holding the block being stacked.
I can only stack a block on top of another block if the block onto which I am stacking the block is clear.
Once I put down or stack a block, my hand becomes empty.
"""


def random_config(blocks, rng, stack_p):
    """Random valid Blocksworld configuration -> under[block] = block-below or 'table'."""
    order = list(blocks)
    rng.shuffle(order)
    under, tops = {}, []
    for b in order:
        if tops and rng.random() < stack_p:
            t = rng.choice(tops)
            under[b] = t
            tops.remove(t)
        else:
            under[b] = "table"
        tops.append(b)
    return under


def on_relations(under):
    return sorted((x, under[x]) for x in under if under[x] != "table")


def gen_instance(seed, n_blocks):
    """Deterministic instance for (seed, n_blocks). Goal on-relations are disjoint from the
    initial state's (init satisfies zero goal conditions) and number >= 2 for a gradient."""
    rng = random.Random(seed)
    blocks = PALETTE[:n_blocks]
    init = random_config(blocks, rng, stack_p=0.5)
    init_on = set(on_relations(init))
    best = None
    for _ in range(400):
        goal = random_config(blocks, rng, stack_p=0.68)
        gon = on_relations(goal)
        if any(r in init_on for r in gon):
            continue  # goal must share no on-relation with init
        if len(gon) >= 2:
            best = (goal, gon)
            break
        if best is None or len(gon) > len(best[1]):
            best = (goal, gon)
    assert best and best[1], f"seed {seed}: no disjoint goal found"
    return blocks, init, best[1]


def clause_state(under):
    """PlanBench-style initial-condition clauses."""
    clear = [b for b in sorted(under) if all(v != b for v in under.values())]
    parts = [f"the {b} block is clear" for b in clear]
    parts.append("the hand is empty")
    for x, y in on_relations(under):
        parts.append(f"the {x} block is on top of the {y} block")
    for b in sorted(under):
        if under[b] == "table":
            parts.append(f"the {b} block is on the table")
    return ", ".join(parts)


def render(blocks, init, goal_on):
    goal_clauses = " and ".join(f"the {x} block is on top of the {y} block" for x, y in goal_on)
    return (
        DOMAIN
        + "\n[STATEMENT]\n"
        + f"As initial conditions I have that, {clause_state(init)}.\n"
        + f"My goal is to have that {goal_clauses}.\n"
    )


PROMPT = (
    "Task {tid}: task.md describes a Blocksworld puzzle — an initial arrangement of blocks, "
    "a goal arrangement, and the rules for the four actions (pick up, put down, stack, "
    "unstack). Find a plan that reaches the goal and write it to output/plan.txt, one action "
    "per line, using EXACTLY these forms and nothing else: 'pick up the X block', 'put down "
    "the X block', 'stack the X block on top of the Y block', 'unstack the X block from on "
    "top of the Y block' (X, Y are block colors). Grading simulates your plan under the "
    "stated rules: you earn partial credit for the fraction of goal conditions achieved and "
    "full credit only if every goal condition holds and every action was legal. Execution "
    "stops at the first action whose preconditions are not met, so order the steps carefully."
)

DIFF_ORDER = ["easy", "medium", "hard"]


def n_blocks_sequence(quota):
    """Ordered block-count list for a split: easies, then mediums (4/5), then hards (6/7)."""
    seq = [3] * quota["easy"]
    seq += [4 if i % 2 == 0 else 5 for i in range(quota["medium"])]
    seq += [6 if i % 2 == 0 else 7 for i in range(quota["hard"])]
    return seq


def difficulty(n):
    return "easy" if n == 3 else "medium" if n <= 5 else "hard"


def spread_interleave(seq):
    """Reorder a difficulty-grouped block-count list so tiers (and the 4/5, 6/7 alternations
    within them) are spread evenly across the whole list. Each item gets a key
    (position_within_its_run + 0.5)/run_length placing it uniformly in [0,1); sorting by that
    key interleaves the tiers proportionally, so pick_evenly later samples every block count.
    Deterministic. Returns the reordered block counts."""
    runs = {}
    for n in seq:
        runs.setdefault(n, 0)
    counts = {n: seq.count(n) for n in runs}
    pos = dict.fromkeys(runs, 0)
    keyed = []
    for i, n in enumerate(seq):
        keyed.append(((pos[n] + 0.5) / counts[n], n, i))
        pos[n] += 1
    keyed.sort()
    return [n for _, n, _ in keyed]


def build_split(split):
    base = SEED_BASE[split]
    seq = spread_interleave(n_blocks_sequence(FULL_QUOTA[split]))
    instances = []  # (seed, blocks, init, goal_on, n)
    for i, n in enumerate(seq):
        blocks, init, goal_on = gen_instance(base + i, n)
        instances.append((base + i, blocks, init, goal_on, n))

    lite = suitegen.pick_evenly(instances, LITE[split])
    for size, chosen in [("full", instances), ("lite", lite)]:
        w = suitegen.SuiteWriter(os.path.join(EVAL, f"bw-{split}-{size}"))
        for i, (seed, blocks, init, goal_on, n) in enumerate(chosen, 1):
            w.add_task(
                f"t{i}", PROMPT.format(tid=f"t{i}"),
                model_files={"task.md": render(blocks, init, goal_on)},
                grader_files={"instance.json": {
                    "blocks": blocks,
                    "init": {"on": [list(p) for p in on_relations(init)],
                             "ontable": [b for b in sorted(init) if init[b] == "table"]},
                    "goal": {"on": [list(p) for p in goal_on]},
                }},
                required=["plan.txt"],
                meta={
                    "seed": seed,
                    "n_blocks": n,
                    "difficulty": difficulty(n),
                    "goal_conditions": len(goal_on),
                },
            )
        w.finish()
        shutil.copyfile(GRADER, os.path.join(EVAL, f"bw-{split}-{size}", "run-eval.py"))
        print(f"bw-{split}-{size}: grader copied")


def main():
    for split in ["train", "val", "test"]:
        build_split(split)


if __name__ == "__main__":
    main()
