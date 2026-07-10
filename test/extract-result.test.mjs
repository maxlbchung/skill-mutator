// extractResultJson (agents/claude-mutator.mjs): the {summary, reasoning} contract survives every
// final-text shape the model actually produces. The old trailing-regex lost the summary when the
// model fenced the JSON (observed: run d4434febbc901d61 round 2 — champion round, null summary in
// the DB/UI) and would emit multi-line output for pretty-printed JSON, which mutate.js (last-line
// parse) also lost. The extractor must always return ONE line of valid JSON, or null.
import test from "node:test";
import assert from "node:assert/strict";
import { extractResultJson } from "../agents/claude-mutator.mjs";

const OBJ = { summary: "did a thing", reasoning: "because it helps" };
const LINE = JSON.stringify(OBJ);

test("plain trailing JSON (the shape the old regex handled)", () => {
  assert.equal(extractResultJson(`Some closing prose.\n\n${LINE}`), LINE);
});

test("JSON wrapped in a ```json fence — the round-2 data-loss shape", () => {
  const text = `**What I did:** stuff.\n\n\`\`\`json\n${LINE}\n\`\`\``;
  assert.deepEqual(JSON.parse(extractResultJson(text)), OBJ);
});

test("pretty-printed JSON re-serializes to ONE line (mutate.js parses the last stdout line)", () => {
  const pretty = JSON.stringify(OBJ, null, 2);
  const out = extractResultJson(`done.\n\`\`\`json\n${pretty}\n\`\`\``);
  assert.ok(!out.includes("\n"), "single line");
  assert.deepEqual(JSON.parse(out), OBJ);
});

test("earlier braces in the prose do not poison the extraction", () => {
  const text = `The {summary, reasoning} contract is honored. Config was {a: 1}.\n\n${LINE}`;
  assert.deepEqual(JSON.parse(extractResultJson(text)), OBJ);
});

test("braces inside the JSON strings survive", () => {
  const tricky = { summary: "added {x} handling", reasoning: "the {y} case failed" };
  const out = extractResultJson("```json\n" + JSON.stringify(tricky) + "\n```");
  assert.deepEqual(JSON.parse(out), tricky);
});

test("no JSON anywhere → null (caller falls back to {summary:null,reasoning:null})", () => {
  assert.equal(extractResultJson("I made the change described above."), null);
  assert.equal(extractResultJson(""), null);
  assert.equal(extractResultJson(null), null);
});

test("a JSON array is not a result object → null", () => {
  assert.equal(extractResultJson('["not", "a", "result"]'), null);
});
