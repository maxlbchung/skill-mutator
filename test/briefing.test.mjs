// renderForAgent: the mutator briefing. Pins the distillation-era wording (objective frame, the
// validation-gate overfitting steer, the file-authority tail) and the solve-phase "expert
// demonstrations" section — a container-relative ../solve/ pointer for every task (matching what
// mutate.js stages — never a path outside the container), inline evidence blobs prioritized by
// the incumbent's worst failures, absent entirely when solve is off.
import test from "node:test";
import assert from "node:assert/strict";
import { renderForAgent, renderHistoryForMeta } from "../scripts/loop.js";

const MODELS = ["claude-haiku-4-5-20251001"];
const incumbent = { round: 2, scores: { eval: 0.7, cost: 0.1, steps: 0.05, composite: 0.68 } };

const solveRow = (task, over = {}) => ({
  task,
  attempt: 0,
  score: 1,
  evidence: `═══ task ═══\n# Task\nsolve ${task}\n\n═══ how it was solved ═══\n[thinking] DEMO-${task}`,
  transcript_path: `D:\\data\\solve\\r1\\attempt-0\\cells\\m__control__${task}__00\\stream.jsonl`,
  ...over,
});

const failures = [
  { task: "t2", mean: 0.2, failing: [{ name: "solved", mean: 0.2 }], passing: [], excerpt: null },
  { task: "t1", mean: 0.9, failing: [{ name: "solved", mean: 0.9 }], passing: [], excerpt: null },
];

test("solve section: paths for every task, inline blobs prioritized by worst incumbent failure", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, {
    failures,
    solve: [solveRow("t1"), solveRow("t2"), solveRow("t3")],
    mutatorModel: "claude-opus-4-8",
  });
  assert.match(out, /# Expert demonstrations — YOUR OWN solutions to the training tasks/);
  assert.match(out, /you \(claude-opus-4-8\) solved these training tasks yourself/);
  // every task gets a container-relative staged pointer — NEVER the absolute data/solve path
  for (const t of ["t1", "t2", "t3"]) assert.match(out, new RegExp(`- task ${t}: \\.\\./solve/task-${t}\\.jsonl`));
  assert.ok(!out.includes("D:\\data\\solve"), "absolute solve paths never leak into the briefing");
  // inline blobs are ordered worst-failure-first: t2 (mean 0.2) before t1 (0.9), then t3 (no eval data)
  const i2 = out.indexOf("## task t2 — your solve scored");
  const i1 = out.indexOf("## task t1 — your solve scored");
  assert.ok(i2 >= 0 && i1 >= 0 && i2 < i1, "worst failure inlines first");
  assert.match(out, /DEMO-t2/);
  assert.match(out, /the eval model currently averages 0\.2000/);
});

test("no solve → no demonstrations section; wording markers hold", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures, solve: null });
  assert.ok(!out.includes("Expert demonstrations"));
  // objective carries the distillation frame
  assert.match(out, /DISTILL a working solving method/);
  // tail carries the file authority; the structural rules themselves are in the prompt around the briefing
  // (claude-mutator.mjs) and the guide, so it only points at them
  assert.match(out, /EDIT files, ADD new files, DELETE files/);
  assert.match(out, /The hard rules above are checked deterministically/);
  assert.match(out, /Leave SKILL\.md's frontmatter alone/);
});

test("validation-gate steer prefers transferable method over memorized answers", () => {
  // note-delta list derives from the formula: eval+cost here, so Δsteps is never named
  const formula = { terms: [
    { metric: "eval", coefficient: 1, normalize: "none" },
    { metric: "cost", coefficient: -0.1, normalize: "seed" },
  ] };
  const out = renderForAgent([], incumbent, {}, MODELS, { gatedOnValidation: true, formula });
  assert.match(out, /transferable METHOD and KNOWLEDGE/);
  assert.match(out, /Memorized per-task answers/);
  assert.match(out, /\(Δcomposite, Δeval, Δcost\) — how much, never which tasks/);
  assert.ok(!out.includes("Δsteps"), "metrics outside the formula are never named");
  assert.ok(!out.includes("OVERFITTING"), "no canned rejection diagnosis in the briefing");
});

test("the standing tail steers generality: no harness file names/formats/conditions in the skill", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, {});
  assert.match(out, /Keep the skill GENERAL/);
  assert.match(out, /never reference the harness's file names/);
  assert.match(out, /in any skill file or bundled script/);
});

test("objective IS the user goal: goal.md verbatim, description fallback, generic last resort", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { goal: "GOAL-SENTINEL: a general method, portable anywhere." });
  // the goal IS the objective — no separate "Fixed goal" section, no generated objective prose
  assert.match(out, /# Objective\nGOAL-SENTINEL/);
  assert.ok(!out.includes("Fixed goal for this skill"));
  // the goal renders before the score/evidence sections
  assert.ok(out.indexOf("GOAL-SENTINEL") < out.indexOf("# Current skill scores"));
  // tail swaps the long generic sentence for the short objective pointer — the anchor costs tokens once
  assert.match(out, /true to the objective above/);
  assert.ok(!out.includes("Keep the skill GENERAL"));
  // no goal → the skill's own description becomes the objective
  const desc = renderForAgent([], incumbent, {}, MODELS, { description: "Clean messy CSV exports into canonical form." });
  assert.match(desc, /# Objective\nMake an effective, efficient skill for: Clean messy CSV exports into canonical form\./);
  // neither → generic line; generality sentence intact
  const none = renderForAgent([], incumbent, {}, MODELS, {});
  assert.match(none, /# Objective\nMake an effective, efficient skill for this kind of task/);
  assert.match(none, /Keep the skill GENERAL/);
});

test("run mechanics live in the Scoring section, never in the objective", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { goal: "GOAL-SENTINEL", gatedOnValidation: true });
  const objective = out.slice(out.indexOf("# Objective"), out.indexOf("# Scoring and the KEEP/REJECT gate"));
  for (const marker of ["Maximize", "composite", "KEPT", "eval model"]) {
    assert.ok(!objective.includes(marker), `objective must not carry mechanics (found "${marker}")`);
  }
  assert.match(out, /# Scoring and the KEEP\/REJECT gate/);
  assert.match(out, /The skill is scored by the eval model \(claude-haiku-4-5-20251001\)\./);
  assert.match(out, /A change is KEPT unless the composite is DECISIVELY worse/);
  // the validation split rides the same section as a second paragraph
  assert.match(out, /held-out VALIDATION suite you never see per-task/);
  assert.ok(!out.includes("# The KEEP/REJECT gate is a held-out VALIDATION suite"));
});

test("population parent framing: evidence is labeled as the pool parent, not the incumbent", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures, subjectIsParent: true });
  assert.match(out, /# Current skill scores \(the pool parent you are mutating — created round 2; NOT the pool leader\)/);
  assert.match(out, /# Failure evidence for the skill you are mutating \(training suite, worst composite first\)/);
  assert.match(out, /Per-task scores for the skill you are mutating/);
  assert.ok(!out.includes("Incumbent failure evidence"));
});

test("failure evidence ranks by composite: full-score-but-expensive tasks render with cost/steps", () => {
  const formula = { terms: [
    { metric: "eval", coefficient: 1, normalize: "none" },
    { metric: "cost", coefficient: -0.1, normalize: "seed" },
    { metric: "steps", coefficient: -0.02, normalize: "seed" },
  ] };
  // pre-sorted worst-composite first (failureEvidence sorts): t7 passes every test but is the
  // most expensive task; t3 fails a test yet loses less composite
  const scored = [
    { task: "t7", mean: 1, scores: { eval: 1, cost: 0.31, steps: 9, composite: 0.55 }, failing: [], passing: [{ name: "solved", mean: 1 }], excerpt: null },
    { task: "t3", mean: 0.6, scores: { eval: 0.6, cost: 0.1, steps: 4, composite: 0.58 }, failing: [{ name: "solved", mean: 0.6 }], passing: [], excerpt: null },
  ];
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: scored, formula });
  assert.match(out, /# Incumbent failure evidence \(training suite, worst composite first\)/);
  assert.match(out, /A task can lose composite by failing tests or by costing too much even at full marks\./);
  assert.match(out, /- task t7: composite 0\.550 · eval 1 · cost \$0\.310 · steps 9 · all tests pass/);
  assert.match(out, /- task t3: composite 0\.580 · eval 0\.6 · cost \$0\.100 · steps 4 · failing: solved 0\.6/);
  // renderer preserves the given (composite) order — the expensive full-score task leads
  assert.ok(out.indexOf("- task t7:") < out.indexOf("- task t3:"));
  // full-score tasks live in the per-task table only now — no separate success-evidence block
  assert.ok(!out.includes("- task t7 — passing tests:"), "the standalone passing-tests block is gone");
});

test("all-passing evidence renders the per-task table plainly — no special redirect prose", () => {
  const perfect = [
    { task: "t1", mean: 1, scores: { eval: 1, cost: 0.2, steps: 7, composite: 0.7 }, failing: [], passing: [{ name: "solved", mean: 1 }], excerpt: null },
  ];
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: perfect });
  assert.match(out, /- task t1: composite 0\.700 · eval 1 · all tests pass/);
  assert.ok(!out.includes("full marks —"), "the dead full-marks redirect line is gone");
});

test("failures without per-task scores (legacy shape) still render eval + failing tests", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures });
  assert.match(out, /- task t2: eval 0\.2 · failing: solved 0\.2/);
});

test("crossover merge parents: scores, provenance and a per-task comparison with parent 1, no excerpts", () => {
  const refEvidence = [{
    hash: "abcdef0123456789",
    scores: { eval: 0.8, cost: 0.2, steps: 4, composite: 0.75 },
    failures: [
      { task: "t2", mean: 0.1, failing: [{ name: "solved", mean: 0.1 }], passing: [], excerpt: "SHOULD-NOT-RENDER" },
      { task: "t1", mean: 1, failing: [], passing: [{ name: "solved", mean: 1 }], excerpt: null },
    ],
  }];
  // scores line derives from the formula, like every other score line in the briefing
  const formula = { terms: [
    { metric: "eval", coefficient: 1, normalize: "none" },
    { metric: "cost", coefficient: -0.1, normalize: "seed" },
    { metric: "steps", coefficient: -0.02, normalize: "seed" },
  ] };
  const born = [{ round: 3, sequence: 1, candidate_hash: "abcdef0123456789", accepted: 1, note: "validation" }];
  const out = renderForAgent(born, incumbent, {}, MODELS, { failures, refEvidence, formula });
  assert.match(out, /# Merge parent 2 \(read-only, \.\.\/refs\/parent-2\/\) — its own evaluation/);
  assert.match(out, /Scores: eval 0\.8000, cost \$0\.200, steps 4, composite 0\.7500\. Created in round 3\.1; its rollouts are in \.\.\/evidence\/attempts\/round-3\.1\//);
  assert.match(out, /\.\.\/history\/parent-2-vs-parent-1\.diff/);
  // the closing instruction asks for a merge, not for one small change
  assert.match(out, /Produce ONE merged skill/);
  assert.ok(!out.includes("Make ONE coherent, focused change"));
  // a pure-eval formula hides the unused metrics from the same line
  const pureEval = renderForAgent([], incumbent, {}, MODELS, { failures, refEvidence, formula: { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }] } });
  assert.match(pureEval, /Scores: eval 0\.8000, composite 0\.7500\./);
  assert.match(out, /- parent 2 is ahead on: t1 \(0\.9 vs 1\)/);
  assert.match(out, /- parent 1 is ahead on: t2 \(0\.2 vs 0\.1\)/);
  assert.ok(!out.includes("SHOULD-NOT-RENDER"), "merge parents carry tables only, never transcripts");
  // default framing intact when subjectIsParent is not set
  assert.match(out, /# Incumbent failure evidence/);
});

test("inline-blob budget: SOLVE_EVIDENCE_TASKS caps inlining, paths remain for the rest", () => {
  const many = Array.from({ length: 8 }, (_, i) => solveRow(`t${i + 1}`));
  const fails = many.map((s, i) => ({ task: s.task, mean: i / 10, failing: [{ name: "x", mean: 0 }], passing: [], excerpt: null }));
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: fails, solve: many, mutatorModel: "m" });
  const inlined = (out.match(/## task t\d+ — your solve scored/g) ?? []).length;
  assert.equal(inlined, 5); // SOLVE_EVIDENCE_TASKS
  for (const s of many) assert.ok(out.includes(`- task ${s.task}:`), `${s.task} still listed by path`);
});

test("authorFromScratch: same objective, lean scoring section, instruction is just to create the skill", () => {
  const perfect = [
    { task: "t2", mean: 0.2, failing: [{ name: "solved", mean: 0.2 }], passing: [], excerpt: null },
    { task: "t1", mean: 1.0, failing: [], passing: [{ name: "solved", mean: 1 }], excerpt: null },
  ];
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: perfect, authorFromScratch: true, description: "Normalize messy tabular data." });
  // objective = the skill's end goal, identical framing to any other round
  assert.match(out, /# Objective\nMake an effective, efficient skill for: Normalize messy tabular data\./);
  assert.ok(!out.includes("Improve this skill"));
  assert.ok(!out.includes("EMPTY stub"));
  assert.ok(!out.includes("DISTILL"), "the construction-frame sentence is dropped for the authoring round");
  // instruction is simply to create the initial skill — no "one focused change", no method prescriptions
  assert.match(out, /Create the initial skill\. You have full file authority/);
  assert.ok(!out.includes("Make ONE coherent, focused change"));
  assert.ok(!out.includes("complete first method"));
  // full-score tasks appear only in the per-task table (all tests pass) — the separate block is gone
  assert.match(out, /- task t1: eval 1 · all tests pass/);
  assert.ok(!out.includes("already solves these with no skill"));
  assert.ok(!out.includes("load-bearing"));
  assert.ok(!out.includes("Preserve what already works"));
  // the standing structural contract is unchanged
  assert.match(out, /EDIT files, ADD new files, DELETE files/);
  assert.match(out, /Keep the skill GENERAL/);
});

test("authorFromScratch=false (default) keeps the improve-mode instruction and distill frame", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures });
  assert.match(out, /Make ONE coherent, focused change/);
  assert.match(out, /DISTILL a working solving method/);
  assert.ok(!out.includes("Preserve what already works"), "the vague preserve admonition is gone — the full-score list carries it");
  assert.ok(!out.includes("Create the initial skill."));
});

test("Recent rounds: only the last RECENT_ATTEMPTS render; older summaries drop, ledger pointer stays", () => {
  const attempts = Array.from({ length: 8 }, (_, i) => ({
    round: i,
    accepted: i % 2 === 0,
    summary: `SUMMARY-r${i}`,
    reasoning: `REASONING-r${i}`,
    d_eval: 0.01, d_cost: 0, d_steps: 0, d_composite: 0.01,
    note: null,
    candidate_hash: `cand${i}`,
    parent_hash: i ? `cand${i - 1}` : null,
  }));
  const out = renderForAgent(attempts, incumbent, {}, MODELS, {});
  assert.match(out, /# Recent rounds \(last 5 of 8 — full log: \.\.\/history\/ledger\.md, per-round diffs: \.\.\/history\/round-K\.diff\)/);
  // last 5 (rounds 3..7) render; the older ones (0..2) are dropped from the briefing
  for (const i of [3, 4, 5, 6, 7]) assert.match(out, new RegExp(`SUMMARY-r${i}`));
  for (const i of [0, 1, 2]) assert.ok(!out.includes(`SUMMARY-r${i}`), `round ${i} summary must be dropped`);
  // reasoning is no longer part of the briefing history
  assert.ok(!out.includes("REASONING-r7"), "the reasoning line is dropped from Recent rounds");
  // the pointer to the full log survives even though the older rounds do not
  assert.match(out, /full log: \.\.\/history\/ledger\.md/);
});

test("On demand: the section points at the five staged pull files, descriptions only", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures });
  assert.match(out, /# On demand \(read-only, beside your working directory\)/);
  assert.match(out, /\.\.\/evidence\/current\//);
  assert.match(out, /\.\.\/evidence\/attempts\//);
  assert.match(out, /\.\.\/history\/ledger\.md/);
  assert.match(out, /\.\.\/history\/round-K\.diff/);
  assert.match(out, /\.\.\/tasks\//);
  // no conditional read-triggers: explore-before-deciding lives in the guide's Each round step 1,
  // and post-decision triggers ("any task you target") would undercut it
  assert.ok(!out.includes("any task you target"), "post-decision rollout trigger removed");
  assert.ok(!out.includes("resembles an earlier round"), "post-decision diff trigger removed");
  // single-model runs use the flat evidence path (no model subdirectory)
  assert.match(out, /\.\.\/evidence\/current\/<task>-rep<i>\.md/);
  // multi-model runs gain the per-model subdirectory
  const multiOut = renderForAgent([], incumbent, {}, ["m1", "m2"], { failures });
  assert.match(multiOut, /\.\.\/evidence\/current\/<model>\/<task>-rep<i>\.md/);
});

test("worst-rollout excerpts never inline into the briefing anymore", () => {
  const withExcerpt = [
    { task: "t2", mean: 0.2, scores: { eval: 0.2, cost: 0.1, steps: 3, composite: 0.2 }, failing: [{ name: "solved", mean: 0.2 }], passing: [], excerpt: "EXCERPT-SHOULD-NOT-RENDER" },
  ];
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: withExcerpt });
  assert.ok(!out.includes("EXCERPT-SHOULD-NOT-RENDER"), "excerpt text must not appear in the briefing");
  assert.ok(!out.includes("Worst rollout for task"), "the inline worst-rollout header is gone");
});

test("no inline diff fence — per-round diffs live only in the staged pull files", () => {
  const attempts = [
    { round: 0, accepted: true, summary: "seed", reasoning: null, candidate_hash: "seedhash", parent_hash: null },
    { round: 1, accepted: true, summary: "first change", reasoning: "why", d_eval: 0.02, d_cost: 0, d_steps: 0, d_composite: 0.02, note: null, candidate_hash: "candhash", parent_hash: "seedhash" },
  ];
  const out = renderForAgent(attempts, incumbent, {}, MODELS, {});
  assert.ok(!out.includes("````diff"), "no diff fence renders in the briefing");
  assert.ok(!out.includes("diff vs parent:"), "no per-attempt diff block renders");
  // the summary still shows in Recent rounds
  assert.match(out, /## round 1 — KEPT/);
  assert.match(out, /change: first change/);
});

test("Recent rounds: a kept tie never reads as a win, and deltas name what they are measured against", () => {
  const base = { reasoning: null, d_eval: 0.01, d_cost: 0, d_steps: 0, d_composite: 0.01, parent_hash: "p" };
  const attempts = [
    { ...base, round: 1, accepted: true, summary: "won", candidate_hash: "a", note: "validation Δcomposite +0.0500 — verdict WIN: decisively better" },
    { ...base, round: 2, accepted: true, summary: "tied", candidate_hash: "b", note: "validation Δcomposite +0.0010 — verdict TIE: within noise" },
    { ...base, round: 3, accepted: false, summary: "lost", candidate_hash: "c", note: "validation Δcomposite -0.0500 — verdict LOSS: decisively worse" },
    { ...base, round: 4, accepted: true, summary: "child", candidate_hash: "d", note: null, strategy_role: "mut-child" },
  ];
  const out = renderForAgent(attempts, incumbent, {}, MODELS, {});
  assert.match(out, /## round 1 — WIN\n/);
  assert.match(out, /## round 2 — TIE \(kept\)\n/);
  assert.match(out, /## round 3 — REJECTED\n/);
  assert.match(out, /TIE \(kept\) = kept, but the difference is within noise, so it is no evidence that the edit helped/);
  assert.equal(out.match(/train delta vs the incumbent it was built on:/g).length, 3);
  assert.equal(out.match(/train delta vs its parent:/g).length, 1, "a pool child is compared with the genome it mutated");
});

test("population briefings describe pool admission instead of an incumbent gate", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { poolSize: 4 });
  assert.match(out, /a new skill is KEPT when its composite ranks among the best 4 skills found so far/);
  assert.ok(!out.includes("DECISIVELY worse than the incumbent"));
});

const FORMULA = { terms: [
  { metric: "eval", coefficient: 1, normalize: "none" },
  { metric: "cost", coefficient: -0.1, normalize: "seed" },
  { metric: "steps", coefficient: -0.02, normalize: "seed" },
] };

test("cost and steps read as multiples of the seed, with what they contribute to the composite", () => {
  const scored = [{ task: "t4", mean: 0.5, scores: { eval: 0.5, cost: 0.12, steps: 6, composite: 0.35 }, vsSeed: { cost: 1.2, steps: 1.5 }, failing: [{ name: "solved", mean: 0.5 }], passing: [], reps: [{ model: MODELS[0], scores: [1, 0, 1, 0], unfinished: 0 }] }];
  const inc = { round: 0, scores: { eval: 0.7, cost: 0.086, steps: 5, composite: 0.594 } };
  const out = renderForAgent([], inc, {}, MODELS, { failures: scored, formula: FORMULA, refByModel: { [MODELS[0]]: { cost: 0.1, steps: 4 } } });
  assert.match(out, /- cost: {6}\$0\.0860 per task {2}\(0\.86x seed, contributes -0\.0860\)/);
  assert.match(out, /- steps: {5}5 per task {2}\(1\.25x seed, contributes -0\.0250\)/);
  assert.match(out, /- task t4: composite 0\.350 · eval 0\.5 \[1, 0, 1, 0\] FLAKY · cost 1\.20x seed · steps 1\.50x seed · failing: solved 0\.5/);
  assert.match(out, /often noise: prefer a cause seen in several tasks/);
});

test("replicates tell a flaky task from one that always loses, and unfinished ones are named", () => {
  const t = (task, reps) => ({ task, mean: 0.5, failing: [{ name: "solved", mean: 0.5 }], passing: [], reps });
  const out = renderForAgent([], incumbent, {}, ["a", "b"], { failures: [
    t("t1", [{ model: "a", scores: [0, 0.4], unfinished: 0 }, { model: "b", scores: [0.2], unfinished: 1 }]),
    t("t2", [{ model: "a", scores: [1, 0], unfinished: 0 }]),
  ] });
  assert.match(out, /- task t1: eval 0\.5 a \[0, 0\.4\], b \[0\.2\] \+ 1 unfinished LOSES POINTS IN EVERY REPLICATE/);
  assert.match(out, /- task t2: eval 0\.5 a \[1, 0\] FLAKY/);
});

test("a truncated per-task list says so and names the full table", () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ task: `t${i}`, mean: 0.5, failing: [{ name: "solved", mean: 0.5 }], passing: [] }));
  const out = renderForAgent([], incumbent, {}, MODELS, { failures: many });
  assert.match(out, /The 8 worst of 11 tasks for the incumbent/);
  assert.match(out, /\.\.\/evidence\/current\/INDEX\.md/);
  assert.equal(out.match(/^- task t/gm).length, 8);
});

test("history: rounds are counted, siblings are told apart, and what was never scored is not called REJECTED", () => {
  const row = (round, sequence, over) => ({ round, sequence, candidate_hash: `h${round}${sequence}`, parent_hash: "h00", accepted: 0, summary: `S${round}.${sequence}`, note: "validation Δcomposite -0.0100", ...over });
  const attempts = [
    row(0, 0, { parent_hash: null, accepted: 1, note: null }),
    row(1, 0, { accepted: 1, d_composite: 0.1, d_eval: 0.1, d_cost: 0.05, d_steps: 1, note: "validation Δcomposite +0.1000 — verdict WIN: decisively better than the incumbent — Δcomposite +0.1000, SE 0.0100, paired over 9 tasks; noise band ±0.0220 (1.32·SE, 2 pooled df)" }),
    row(1, 1, {}),
    row(2, 0, { candidate_hash: null, note: "mutate failed: timed out" }),
    row(3, 0, { candidate_hash: "h10", parent_hash: "h00", note: "duplicate of round 1 — byte-identical skill, not scored again" }),
    row(4, 0, { parent_hash: "h10", accepted: 1, note: "validation Δcomposite +0.0100" }),
    row(5, 0, { accepted: null, note: null }),
  ];
  const out = renderForAgent(attempts, { ...incumbent, candidateHash: "h40" }, {}, MODELS, { failures, formula: FORMULA, refByModel: { [MODELS[0]]: { cost: 0.1, steps: 4 } } });
  assert.match(out, /# Recent rounds \(last 5 of 5 —/);
  assert.match(out, /## round 1\.1 — REJECTED\n/);
  assert.match(out, /## round 2 — NOT EVALUATED\n/);
  assert.match(out, /## round 3 — NOT EVALUATED\n/);
  assert.ok(!out.includes("## round 5"), "an unscored sibling of this round belongs to the This round section");
  assert.match(out, /Lineage of this skill: 0 -> 1 -> 4\./);
  assert.match(out, /Candidates of one round K are numbered K, K\.1, K\.2/);
  assert.match(out, /cost \+0\.50x seed, steps \+0\.25x seed/);
  assert.ok(out.includes("SE 0.0100") && !out.includes("noise band"), "the band arithmetic stays in the ledger");

  const log = renderHistoryForMeta(attempts, FORMULA, { setup: "SETUP", table: "TABLE" });
  assert.ok(log.startsWith("SETUP\n") && log.endsWith("TABLE"));
  assert.match(log, /## round 5 — IN PROGRESS \(this round, not scored yet\)/);
  assert.match(log, /## round 4 — KEPT\nparent: round 1\n/);
  assert.match(log, /noise band/);
});

test("a repair briefing keeps the facts and drops every instruction to make a change", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures, strategyHint: "HINT-SENTINEL", repair: true });
  assert.match(out, /# Incumbent failure evidence/);
  assert.ok(!out.includes("HINT-SENTINEL"));
  assert.ok(!out.includes("Make ONE coherent"));
});
