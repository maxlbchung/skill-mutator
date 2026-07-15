// Guards the skill-authoring guide seam (agents/skill-authoring/SKILL.md → mutate prompt): the
// guide loads with its frontmatter stripped, is embedded in BOTH prompt shapes (fresh + fix)
// between the task rules and the briefing, and its absence degrades to the pre-guide prompt
// instead of breaking the round. Pure file reads — no claude, no network, no spend.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAuthoringGuide, buildMutatePrompt, stageGuideFiles } from "../agents/claude-mutator.mjs";

const GUIDE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents", "skill-authoring");

test("loadAuthoringGuide: core guide exists, frontmatter stripped, carries the always-needed topics", () => {
  const g = loadAuthoringGuide();
  assert.ok(g.length > 500, "guide is non-trivial");
  assert.ok(!g.startsWith("---"), "frontmatter is stripped");
  assert.match(g, /^# Skill authoring guide/, "body starts at the H1, not the frontmatter");
  // The always-embedded core: billing model, per-round process, generality, critic rules —
  // detail topics live in ../guide/ files (next test), pointed to with when-to-read triggers.
  assert.match(g, /pasted verbatim at the top of EVERY task\s+prompt/, "billing: SKILL.md always paid");
  assert.match(g, /costs nothing until the solver chooses/, "billing: support files pay-per-use");
  assert.match(g, /Never hardcode\s+an input filename/, "the stay-general rule stays inline");
  assert.match(g, /Find WHY before choosing/, "each-round orders: where -> why -> change");
  assert.match(g, /the history is gathered knowledge/, "past attempts' diffs+verdicts framed as knowledge");
  assert.match(g, /Hard rules the critic enforces/);
  for (const f of ["scoring.md", "scripts.md", "structure.md"]) {
    assert.ok(g.includes(`../guide/${f}`), `core points to ../guide/${f}`);
  }
  assert.ok(!/When to ship a script/i.test(g), "script detail moved out of the core");
});

test("guide detail files exist and carry the moved topics", () => {
  const read = (f) => fs.readFileSync(path.join(GUIDE_DIR, f), "utf-8");
  const scoring = read("scoring.md");
  assert.match(scoring, /output ×5\.0/, "states the output-token weight");
  assert.match(scoring, /The briefing is\s+authoritative/, "defaults labeled, briefing wins");
  const scripts = read("scripts.md");
  assert.match(scripts, /When to ship a script/i);
  assert.match(scripts, /I\/O-agnostic/, "scripts must not hardcode the eval's files or formats");
  const structure = read("structure.md");
  assert.match(structure, /References, examples, templates/i);
  assert.match(structure, /One file or many/i, "the splitting rules live here");
  assert.match(structure, /never both copies of the same example/, "example placement is a decision, not a mandate");
});

test("stageGuideFiles: detail files land in <container>/guide, resolvable as ../guide from the skill dir", () => {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), "guide-stage-"));
  const skillDir = path.join(container, "skill");
  fs.mkdirSync(skillDir, { recursive: true });
  assert.equal(stageGuideFiles(skillDir), true);
  for (const f of ["scoring.md", "scripts.md", "structure.md"]) {
    assert.ok(fs.existsSync(path.join(skillDir, "..", "guide", f)), `../guide/${f} resolves`);
  }
  assert.ok(!fs.existsSync(path.join(container, "guide", "SKILL.md")), "the core itself is not staged (it is embedded)");
  // non-fatal contract: an unreadable guide dir degrades to false, never throws
  assert.equal(stageGuideFiles(skillDir, path.join(container, "nope", "SKILL.md")), false);
});

test("loadAuthoringGuide: a missing file yields '' (round never fails on the guide)", () => {
  assert.equal(loadAuthoringGuide(path.join("does", "not", "exist.md")), "");
});

test("buildMutatePrompt: fresh shape embeds guide between the hard rules and the briefing", () => {
  const p = buildMutatePrompt({ briefing: "BRIEFING-SENTINEL", crossover: "", guide: "GUIDE-SENTINEL" });
  const rules = p.indexOf("Hard rules:");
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
