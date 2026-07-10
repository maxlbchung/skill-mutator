// renderForAgent: the mutator briefing. Pins the distillation-era wording (objective frame, the
// validation-gate overfitting steer, the file-authority tail) and the solve-phase "expert
// demonstrations" section — a container-relative ../solve/ pointer for every task (matching what
// mutate.js stages — never a path outside the container), inline evidence blobs prioritized by
// the incumbent's worst failures, absent entirely when solve is off.
import test from "node:test";
import assert from "node:assert/strict";
import { renderForAgent } from "../scripts/loop.js";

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
  // tail carries the file-authority + reachability + reserved-name contract
  assert.match(out, /EDIT files, ADD new files, DELETE files/);
  assert.match(out, /reachable from SKILL\.md through a chain of references/);
  assert.match(out, /`eval`, `skill-building`, `\.git`, or `node_modules`/);
});

test("validation-gate steer prefers transferable method over memorized answers", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { gatedOnValidation: true });
  assert.match(out, /transferable METHOD and KNOWLEDGE/);
  assert.match(out, /Memorized per-task answers/);
  assert.match(out, /OVERFITTING to the specific training tasks/);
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
  assert.match(out, /OVERFITTING to the specific training tasks/);
  assert.ok(!out.includes("# The KEEP/REJECT gate is a held-out VALIDATION suite"));
});

test("population parent framing: evidence is labeled as the pool parent, not the incumbent", () => {
  const out = renderForAgent([], incumbent, {}, MODELS, { failures, subjectIsParent: true });
  assert.match(out, /# Current skill scores \(the pool parent you are mutating — created round 2; NOT the pool leader\)/);
  assert.match(out, /# Failure evidence for the skill you are mutating \(training suite, worst tasks first\)/);
  assert.match(out, /Per-task mean test scores for the skill you are mutating/);
  assert.ok(!out.includes("Incumbent failure evidence"));
});

test("crossover merge parents: each ref parent's scores + pass/fail tables render, no excerpts", () => {
  const refEvidence = [{
    hash: "abcdef0123456789",
    scores: { eval: 0.8, cost: 0.2, steps: 4, composite: 0.75 },
    failures: [
      { task: "t9", mean: 0.5, failing: [{ name: "solved", mean: 0.5 }], passing: [], excerpt: "SHOULD-NOT-RENDER" },
      { task: "t1", mean: 1, failing: [], passing: [{ name: "solved", mean: 1 }], excerpt: null },
    ],
  }];
  const out = renderForAgent([], incumbent, {}, MODELS, { failures, refEvidence });
  assert.match(out, /# Merge parent abcdef012345 — its own evaluation \(the read-only second parent\)/);
  assert.match(out, /Scores: eval 0\.8000, cost 0\.2000, steps 4\.0000, composite 0\.7500\./);
  assert.match(out, /- task t9 \(mean 0\.5000\) — failing tests: solved 0\.5000/);
  assert.match(out, /Tasks it already solves at full score: t1\./);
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
  // full-score tasks are stated as fact (pass with no skill), not as skill-text to preserve
  assert.match(out, /the eval model already solves these with no skill:/);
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
  assert.match(out, /Preserve what already works/);
  assert.ok(!out.includes("Create the initial skill."));
});
