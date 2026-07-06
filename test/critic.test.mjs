// checkReferences: skill/ mentions + md links must resolve inside the genome; fenced code blocks are
// never scanned; parenthesized / titled / <>-wrapped link targets parse.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkReferences } from "../scripts/critic.js";

function genome(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "critic-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test("valid skill/ references and md links pass", () => {
  const dir = genome({
    "SKILL.md": "Read `./skill/rules.json` and see [examples](examples.md#worked-examples).",
    "rules.json": "[]",
    "examples.md": "# Worked examples\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a skill/ pointer to a missing file is broken", () => {
  const dir = genome({ "SKILL.md": "Apply `./skill/gone.json` rules." });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.equal(r.broken[0].kind, "missing-skill-file");
});

test("references inside fenced code blocks are ignored", () => {
  const dir = genome({
    "SKILL.md": "Example transcript:\n\n```\ncat skill/imaginary.txt\n[link](nowhere.md)\n```\n\nDone.",
  });
  assert.equal(checkReferences(dir).ok, true);
});

test("inline code spans ARE still checked", () => {
  const dir = genome({ "SKILL.md": "Read `skill/missing.json` first." });
  assert.equal(checkReferences(dir).ok, false);
});

test("a missing md link target is broken; parens and titles in targets parse", () => {
  const dir = genome({
    "SKILL.md": '[a](gone.md) and [b](file(1).md) and [c](real.md "a title")',
    "file(1).md": "# ok\n",
    "real.md": "# ok\n",
  });
  const r = checkReferences(dir);
  assert.equal(r.broken.length, 1);
  assert.equal(r.broken[0].ref, "gone.md");
});

test("a missing anchor is broken; headings inside fences do not count", () => {
  const dir = genome({
    "SKILL.md": "[x](doc.md#real) [y](doc.md#fake) [z](doc.md#fenced)",
    "doc.md": "# Real\n\n```\n# Fenced\n```\n",
  });
  const kinds = checkReferences(dir).broken.map((b) => b.ref).sort();
  assert.deepEqual(kinds, ["doc.md#fake", "doc.md#fenced"]);
});

test("escapes (.. and absolute) are broken", () => {
  const dir = genome({ "SKILL.md": "See `skill/../../etc/passwd` and [x](../outside.md)." });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.deepEqual([...new Set(r.broken.map((b) => b.kind))], ["escape"]);
});
