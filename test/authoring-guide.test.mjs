// Guards the skill-authoring guide seam (agents/skill-authoring/SKILL.md → mutate prompt): the
// guide loads with its frontmatter stripped, is embedded in BOTH prompt shapes (fresh + fix)
// between the task rules and the briefing, and its absence degrades to the pre-guide prompt
// instead of breaking the round. Pure file reads — no claude, no network, no spend.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadAuthoringGuide, buildMutatePrompt } from "../agents/claude-mutator.mjs";

test("loadAuthoringGuide: default guide exists, frontmatter stripped, covers the advertised topics", () => {
  const g = loadAuthoringGuide();
  assert.ok(g.length > 500, "guide is non-trivial");
  assert.ok(!g.startsWith("---"), "frontmatter is stripped");
  assert.match(g, /^# Skill authoring guide/, "body starts at the H1, not the frontmatter");
  // The topics the guide exists to teach — cost mechanics, scripts, references, structure, critic rules.
  assert.match(g, /output ×5\.0/, "states the output-token weight");
  assert.match(g, /cache/i, "covers cache vs output pricing");
  assert.match(g, /When to ship a script/i);
  assert.match(g, /References, examples, templates/i);
  assert.match(g, /Hard rules the critic enforces/i);
  // Generality: no harness file names anywhere (including scripts) — prompt-level steer only.
  assert.match(g, /I\/O-agnostic/, "scripts must not hardcode the eval's files or formats");
  assert.match(g, /Never hardcode an input filename/, "the stay-general rule covers every file");
});

test("loadAuthoringGuide: a missing file yields '' (round never fails on the guide)", () => {
  assert.equal(loadAuthoringGuide(path.join("does", "not", "exist.md")), "");
});

test("buildMutatePrompt: fresh shape embeds guide between the hard rules and the briefing", () => {
  const p = buildMutatePrompt({ briefing: "BRIEFING-SENTINEL", crossover: "", guide: "GUIDE-SENTINEL" });
  const rules = p.indexOf("ONE focused, coherent change");
  const guide = p.indexOf("GUIDE-SENTINEL");
  const brief = p.indexOf("BRIEFING-SENTINEL");
  assert.ok(rules >= 0 && guide > rules && brief > guide, "order: rules → guide → briefing");
  assert.match(p, /skill-authoring guide/i, "the guide block is labelled");
  assert.match(p, /eval, skill-building, \.git, or node_modules/, "reserved-name rule intact");
  assert.match(p, /\{"summary": /, "the {summary,reasoning} tail contract survives");
});

test("buildMutatePrompt: fix shape keeps the feedback frame and still carries the guide", () => {
  const p = buildMutatePrompt({ fix: "FEEDBACK-SENTINEL", briefing: "BRIEFING-SENTINEL", guide: "GUIDE-SENTINEL" });
  assert.match(p, /FIXING your previous edit/);
  const fb = p.indexOf("FEEDBACK-SENTINEL");
  const guide = p.indexOf("GUIDE-SENTINEL");
  const brief = p.indexOf("BRIEFING-SENTINEL");
  assert.ok(fb >= 0 && guide > fb && brief > guide, "order: feedback → guide → briefing");
});

test("buildMutatePrompt: empty guide omits the section entirely (pre-guide prompt shape)", () => {
  const p = buildMutatePrompt({ briefing: "BRIEFING-SENTINEL", guide: "" });
  assert.ok(!/skill-authoring guide/i.test(p), "no guide label when there is no guide");
  assert.match(p, /BRIEFING-SENTINEL/);
});

test("buildMutatePrompt: crossover block lands before the guide in the fresh shape", () => {
  const p = buildMutatePrompt({ briefing: "B", crossover: "\n\nMERGE-SENTINEL", guide: "GUIDE-SENTINEL" });
  assert.ok(p.indexOf("MERGE-SENTINEL") < p.indexOf("GUIDE-SENTINEL"), "order: crossover → guide");
});
