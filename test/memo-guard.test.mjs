// Copied-training-text advisory (memo-guard.js), and the frontmatter freeze (genome.js restoreFrontmatter).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memoNote, memorisedText, taskTexts } from "../scripts/memo-guard.js";
import { restoreFrontmatter } from "../scripts/genome.js";
import { activeMetrics, contribution } from "../scripts/formulas.js";
import branching from "../scripts/strategies/branching.js";

const tree = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memo-"));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
};
const shared = "Normalize the messy table in the input file and write the cleaned result to the output path.";
const tasks = [
  { id: "t1", text: `Task t1: ${shared}\nZelda Fitzgerald,Montgomery,1900,novelist,painter,dancer,Asheville,1948` },
  { id: "t2", text: `Task t2: ${shared}\nOtto Dix,Untermhaus,1891,painter,printmaker,Dresden,Singen,1969` },
  { id: "wtq-1042", text: `Task wtq-1042: ${shared}` },
];
const hits = (parent, candidate) => memorisedText({ parentDir: tree({ "SKILL.md": parent }), candidateDir: tree(candidate), tasks });

test("a copied row is found, with its task and file; general method and shared instructions are not", () => {
  const found = hits("body", { "SKILL.md": "body", "examples.md": "e.g. zelda fitzgerald, montgomery, 1900, novelist, painter, dancer, asheville, 1948" });
  assert.deepEqual(found.map((h) => [h.task, h.file]), [["t1", "examples.md"]]);
  assert.match(memoNote(found), /possible copied training text .*examples\.md contains ".*zelda.*training task t1/);
  assert.deepEqual(hits("body", { "SKILL.md": `${shared} Trim whitespace, lowercase every field, then drop blank rows before removing duplicates.` }), []);
  assert.equal(memoNote([]), null);
});

test("only what this edit added counts, and ids count when they are distinctive or called a task", () => {
  const row = tasks[0].text.split("\n")[1];
  assert.deepEqual(hits(row, { "SKILL.md": `${row}\nmore` }), []);
  assert.equal(hits("b", { "SKILL.md": "As in wtq-1042, sort first." })[0].task, "wtq-1042");
  assert.equal(hits("b", { "SKILL.md": "Task t2 needs care." })[0].task, "t2");
  assert.deepEqual(hits("b", { "SKILL.md": "Set t1 = min(xs)." }), []);
});

test("task text is the prompt and its declared inputs, never the grader's files beside them", () => {
  const dir = tree({ "fixtures/a/in.csv": "INPUT", "fixtures/a/expected.csv": "ANSWER-KEY" });
  const [t] = taskTexts({ tasks: [{ id: "a", prompt: "P", inputs: ["in.csv", "../../outside"] }] }, dir);
  assert.match(t.text, /P\nINPUT/);
  assert.ok(!t.text.includes("ANSWER-KEY"));
});

test("frontmatter goes back to the parent's; the authoring round keeps its description", () => {
  const parent = "---\nname: real\ndescription: |\n  two\n  lines\n---\n\nold\n";
  const run = (text, opts, p = parent) => { const c = tree({ "SKILL.md": text }); restoreFrontmatter(c, tree({ "SKILL.md": p }), opts); return fs.readFileSync(path.join(c, "SKILL.md"), "utf-8"); };
  const want = "---\nname: real\ndescription: |\n  two\n  lines\n---\n\nnew\n";
  assert.equal(run("---\nname: other\ndescription: changed\n---\n\nnew\n"), want);
  assert.equal(run("\nnew\n"), want, "dropped frontmatter comes back");
  assert.equal(run(parent), parent, "an untouched skill keeps its bytes, so a no-op still hashes the same");
  assert.equal(run("---\nname: other\nunclosed\n"), "---\nname: other\nunclosed\n", "left for the critic");
  assert.equal(run("---\nname: other\ndescription: mine\n---\nbody\n", { authored: true }, "---\nname: real\ndescription: (empty)\n---\n"), "---\nname: real\ndescription: mine\n---\nbody\n");
});

test("a zero coefficient is not a metric the score reads; contribution is the signed share", () => {
  const f = { terms: [{ metric: "eval", coefficient: 1, normalize: "none" }, { metric: "cost", coefficient: -0.1, normalize: "seed" }, { metric: "steps", coefficient: 0, normalize: "seed" }] };
  assert.deepEqual([...activeMetrics(f)], ["eval", "cost"]);
  assert.ok(Math.abs(contribution(f, "cost", { cost: 3 }, { cost: 2 }) + 0.15) < 1e-12);
});

test("branching siblings get the stated objective, not the first implementation, as the round's target", () => {
  const ctx = branching.siblingContext([
    { objective: "Stop dropping rows with empty cells", summary: "added a checklist", label: "4" },
    { objective: null, summary: "added a script", label: "4.1" },
  ]);
  assert.match(ctx, /Round objective .*: Stop dropping rows with empty cells\n/);
  assert.match(ctx, /- 4: added a checklist \(diff: \.\.\/history\/round-4\.diff\)\n- 4\.1: added a script/);
  assert.match(branching.siblingContext([{ objective: null, summary: "only a summary", label: "2" }]), /Round objective .*: only a summary/);
});
