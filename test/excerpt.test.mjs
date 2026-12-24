// excerpt.js (pipeline §1): stream.jsonl → compact trajectory, and captureExcerpts persisting a
// full-trajectory evidence blob for EVERY skill cell BEFORE the cell artifacts are pruned.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../scripts/db.js";
import { excerptStream, buildEvidence, buildSolveEvidence, captureExcerpts, FULL_EVIDENCE_MAX_CHARS } from "../scripts/eval/excerpt.js";
import { cellDirName } from "../scripts/eval/cells.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "excerpt-test-"));

const STREAM_LINES = [
  { type: "system", subtype: "init" },
  {
    type: "assistant",
    message: {
      id: "m1",
      content: [
        { type: "thinking", thinking: "The plan: trim, then lower, then drop blanks." },
        { type: "text", text: "I will normalize the input file now." },
        { type: "tool_use", id: "tu1", name: "Bash", input: { command: "python normalize.py" } },
      ],
    },
  },
  {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: [{ type: "text", text: "Traceback: KeyError 'dedupe'" }] }] },
  },
  { type: "result", result: "wrote output.txt", usage: {} },
];

function writeStream(file, lines = STREAM_LINES) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

test("excerptStream keeps assistant text, tool calls, tool errors, and the result", () => {
  const dir = tmp();
  const file = path.join(dir, "stream.jsonl");
  writeStream(file);
  const ex = excerptStream(file);
  assert.match(ex, /\[assistant\] I will normalize/);
  assert.match(ex, /\[tool\] Bash .*normalize\.py/);
  assert.match(ex, /\[tool error\] Traceback: KeyError/);
  assert.match(ex, /\[result\] wrote output\.txt/);
  assert.ok(!ex.includes("[thinking]")); // stripped by default
});

test("detail: full shows what was written and seen, with newlines, and says how much it cut", () => {
  const file = path.join(tmp(), "stream.jsonl");
  const program = `import csv\n${"x = 1\n".repeat(20)}print("end")`;
  writeStream(file, [
    { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "a", name: "Write", input: { content: program, file_path: "run.py" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "y".repeat(5000) }] } },
  ]);
  const full = excerptStream(file, { detail: "full" });
  assert.ok(full.includes(`[tool] Write file_path: run.py\ncontent:\n${program}`), full);
  assert.match(full, /\[tool output\] y{400}… \[\+4600 chars\]/);
  const brief = excerptStream(file);
  assert.ok(!brief.includes("[tool output]"));
  assert.ok(!brief.includes('print("end")'));
});

test("excerptStream keepThinking preserves thinking blocks, clipped per block", () => {
  const dir = tmp();
  const file = path.join(dir, "stream.jsonl");
  writeStream(file);
  const ex = excerptStream(file, { keepThinking: true });
  assert.match(ex, /\[thinking\] The plan: trim, then lower/);

  const long = [{ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "y".repeat(2000) }] } }];
  writeStream(file, long);
  const clipped = excerptStream(file, { keepThinking: true, thinkingClip: 100 });
  assert.match(clipped, /\[thinking\] y{100}…/);
});

test("excerptStream elide: 'middle' keeps head AND tail", () => {
  const dir = tmp();
  const file = path.join(dir, "stream.jsonl");
  const many = Array.from({ length: 50 }, (_, i) => ({
    type: "assistant",
    message: { id: `m${i}`, content: [{ type: "text", text: `step ${i} ${"x".repeat(80)}` }] },
  }));
  writeStream(file, [...many, { type: "result", result: "THE-END" }]);
  const ex = excerptStream(file, { maxChars: 600, elide: "middle" });
  assert.match(ex, /step 0 /);     // the head (the approach) survives
  assert.match(ex, /THE-END/);     // the tail (the conclusion) survives
  assert.match(ex, /chars elided/);
});

test("excerptStream keeps the TAIL under maxChars; missing file → null", () => {
  const dir = tmp();
  const file = path.join(dir, "stream.jsonl");
  const many = Array.from({ length: 50 }, (_, i) => ({
    type: "assistant",
    message: { id: `m${i}`, content: [{ type: "text", text: `step ${i} ${"x".repeat(80)}` }] },
  }));
  writeStream(file, [...many, { type: "result", result: "THE-END" }]);
  const ex = excerptStream(file, { maxChars: 500 });
  assert.ok(ex.length <= 501); // "…" + 500
  assert.ok(ex.startsWith("…"));
  assert.match(ex, /THE-END/); // the tail survives, the head is dropped
  assert.equal(excerptStream(path.join(dir, "nope.jsonl")), null);
});

test("buildEvidence assembles task block, workspace files, deliverable, grader verdict, and trajectory", () => {
  const dir = tmp();
  const workDir = path.join(dir, "eval");
  const cellDir = path.join(workDir, "cells", "c1");
  fs.mkdirSync(path.join(cellDir, "output"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "prompts", "t9"), { recursive: true });
  const promptFile = path.join(workDir, "prompts", "t9", "skill.md");
  // prompt = skill body + task block; evidence must keep the task block and DROP the skill body
  fs.writeFileSync(promptFile, "SKILL-BODY-NOT-EVIDENCE\n\n# Task\n\nSolve the problem described in question.txt");
  fs.writeFileSync(path.join(cellDir, "question.txt"), "Given N integers, sort them.");
  fs.writeFileSync(path.join(cellDir, "stderr.log"), "HARNESS-NOISE");
  fs.writeFileSync(path.join(cellDir, "output", "solution.py"), "print(sorted(input()))");
  fs.writeFileSync(path.join(cellDir, "result.json"), JSON.stringify({
    schemaVersion: 1,
    tests: [
      { name: "pass_rate", score: 0.5, detail: "1/2 tests passed — first failure: test 2/2: timeout (12s)" },
      { name: "solved", score: 0, detail: "1/2 tests passed — first failure: test 2/2: timeout (12s)" },
    ],
  }));
  writeStream(path.join(cellDir, "stream.jsonl"));

  const ev = buildEvidence({ cellDir, promptFile });
  assert.match(ev, /# Task/);
  assert.ok(!ev.includes("SKILL-BODY-NOT-EVIDENCE")); // mutator already has the skill body
  assert.match(ev, /question\.txt/);
  assert.match(ev, /Given N integers/);
  assert.match(ev, /solution\.py/);
  assert.match(ev, /print\(sorted/);
  assert.match(ev, /pass_rate: 0\.5/);
  assert.match(ev, /timeout \(12s\)/);
  assert.equal(ev.indexOf("timeout (12s)"), ev.lastIndexOf("timeout (12s)")); // repeated detail deduped
  assert.match(ev, /\[assistant\]/); // trajectory still present
  assert.ok(!ev.includes("HARNESS-NOISE")); // logs/plumbing excluded

  // artifacts partially missing → still yields what exists (trajectory-only cell)
  const bare = path.join(workDir, "cells", "c2");
  writeStream(path.join(bare, "stream.jsonl"));
  const onlyTail = buildEvidence({ cellDir: bare, promptFile: path.join(workDir, "nope.md") });
  assert.match(onlyTail, /\[assistant\]/);
  assert.equal(buildEvidence({ cellDir: path.join(workDir, "cells", "empty"), promptFile: path.join(workDir, "nope.md") }), null);
});

test("buildEvidence honors trajectoryMaxChars, maxChars, and elide options", () => {
  const dir = tmp();
  const cellDir = path.join(dir, "cells", "c1");
  const many = Array.from({ length: 50 }, (_, i) => ({
    type: "assistant", message: { id: `m${i}`, content: [{ type: "text", text: `step ${i} ${"z".repeat(80)}` }] },
  }));
  writeStream(path.join(cellDir, "stream.jsonl"), [...many, { type: "result", result: "THE-END" }]);
  // full-capture mode: middle elide keeps both the approach (head) and the conclusion (tail)
  const full = buildEvidence({ cellDir, promptFile: path.join(dir, "nope.md"), trajectoryMaxChars: 600, elide: "middle" });
  assert.match(full, /step 0 /);
  assert.match(full, /THE-END/);
  assert.match(full, /chars elided/);
  // whole-blob maxChars caps the assembled blob regardless of trajectory budget
  const capped = buildEvidence({ cellDir, promptFile: path.join(dir, "nope.md"), trajectoryMaxChars: 5000, maxChars: 300 });
  assert.ok(capped.length <= 301); // 300 + "…"
});

test("buildSolveEvidence: task + deliverable + grader + thinking-preserving demonstration; control prompt = whole task block", () => {
  const dir = tmp();
  const workDir = path.join(dir, "solve");
  const cellDir = path.join(workDir, "cells", "c1");
  fs.mkdirSync(path.join(cellDir, "output"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "prompts", "t9"), { recursive: true });
  // A CONTROL prompt starts at "# Task" (offset 0, no skill body above it) — the whole file IS the task.
  const promptFile = path.join(workDir, "prompts", "t9", "control.md");
  fs.writeFileSync(promptFile, "# Task\n\nSort the integers in numbers.txt.");
  fs.writeFileSync(path.join(cellDir, "output", "sorted.txt"), "1 2 3");
  fs.writeFileSync(path.join(cellDir, "result.json"), JSON.stringify({ schemaVersion: 1, tests: [{ name: "solved", score: 1 }] }));
  writeStream(path.join(cellDir, "stream.jsonl"));

  const ev = buildSolveEvidence({ cellDir, promptFile });
  assert.match(ev, /# Task/);
  assert.match(ev, /Sort the integers/);
  assert.match(ev, /sorted\.txt/);
  assert.match(ev, /solved: 1/);
  assert.match(ev, /\[thinking\] The plan: trim/); // demonstrations keep the reasoning
  assert.match(ev, /how it was solved/);
  assert.ok(!ev.includes("task files in the cell workspace")); // leaner than buildEvidence
  assert.equal(buildSolveEvidence({ cellDir: path.join(workDir, "cells", "empty"), promptFile: path.join(workDir, "nope.md") }), null);
});

test("captureExcerpts stores every skill cell — all tasks (incl. perfect), all replicates; run meta roundtrips", () => {
  const dir = tmp();
  const db = openDb(path.join(dir, "mutator.db"));
  const workDir = path.join(dir, "eval");
  const evalId = db.insertEvaluation({
    genomeHash: "g1", suiteId: "s", split: "train", model: "m1", replicates: 2,
    conditions: ["skill"], tasks: ["t1", "t2"], artifactsDir: workDir,
  });
  const tokens = { input_tokens: 10, cache_creation_tokens: 0, cache_read_tokens: 0, output_tokens: 0, steps: 1 };
  const settle = (task, rep, scoreSum) => {
    db.writeCellBuild(evalId, { condition: "skill", task, replicate: rep }, tokens, "grading");
    db.ingestCellTests(evalId, { condition: "skill", task, replicate: rep }, { scoreSum, total: 2, tests: [{ name: "a", score: scoreSum / 2 }, { name: "b", score: scoreSum / 2 }] });
  };
  settle("t1", 0, 2); settle("t1", 1, 2);      // perfect — captured anyway
  settle("t2", 0, 1); settle("t2", 1, 0);      // imperfect — both replicates captured
  db.finishEvaluation(evalId);
  // transcripts + grader results for every cell — every skill cell should be excerpted
  for (const task of ["t1", "t2"]) {
    for (const rep of [0, 1]) {
      const cellDir = path.join(workDir, "cells", cellDirName({ model: "m1", condition: "skill", task, replicate: rep }, 2));
      writeStream(path.join(cellDir, "stream.jsonl"));
      fs.writeFileSync(path.join(cellDir, "result.json"), JSON.stringify({ schemaVersion: 1, tests: [{ name: "a", score: 1, detail: "ok" }] }));
    }
  }
  captureExcerpts(db, evalId, { workDir, model: "m1", replicates: 2 });
  const rows = db.excerptsFor(evalId);
  assert.equal(rows.length, 4); // 2 tasks × 2 replicates, the perfect task included
  assert.deepEqual(rows.map((r) => `${r.task}:${r.replicate}`).sort(), ["t1:0", "t1:1", "t2:0", "t2:1"]);
  for (const r of rows) {
    assert.match(r.excerpt, /grader result/);   // grader verdict captured
    assert.match(r.excerpt, /\[tool\] Bash/);    // [tool] trajectory line captured
    assert.ok(r.excerpt.length <= FULL_EVIDENCE_MAX_CHARS); // whole-blob cap respected
  }

  // runs.meta_md / meta_round (pipeline §3) roundtrip
  db.startRun({ id: "r1", status: "running" });
  db.setRunMeta("r1", "- lesson one\n- lesson two", 5);
  const run = db.runById("r1");
  assert.equal(run.meta_md, "- lesson one\n- lesson two");
  assert.equal(run.meta_round, 5);

  // test_runs: appended seqs, per-test replicates, status settling, ordered read-back
  const s1 = db.insertTestRun({ runId: "r1", suiteId: "clean-test", genomeHash: "g1", round: 3, replicates: 2 });
  const s2 = db.insertTestRun({ runId: "r1", suiteId: "clean-test", genomeHash: "g1", round: 3, replicates: 10 });
  assert.equal(s1, 1);
  assert.equal(s2, 2); // appended, never replaced
  db.finishTestRun("r1", s1, "complete");
  db.finishTestRun("r1", s2, "failed");
  const trs = db.testRunsFor("r1");
  assert.deepEqual(trs.map((t) => [t.seq, t.status, t.replicates]), [[1, "complete", 2], [2, "failed", 10]]);
  assert.equal(trs[0].round, 3);
  assert.equal(trs[0].suite_id, "clean-test");
  db.close();
});
