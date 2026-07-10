// checkReferences: skill/ mentions + md links must resolve inside the genome; fenced code blocks are
// never scanned; parenthesized / titled / <>-wrapped link targets parse. Plus the structural passes:
// reserved names (paths the snapshot silently drops) and reachability (every file must be reachable
// from SKILL.md through a chain of references; chains through other .md files are allowed).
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

test("an unreferenced file is an orphan", () => {
  const dir = genome({
    "SKILL.md": "No references here.",
    "notes.md": "# Orphaned\n",
  });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.deepEqual(r.broken, [{ file: "notes.md", ref: "notes.md", kind: "orphan" }]);
});

test("a reference chain SKILL.md -> a.md -> b.md makes both reachable", () => {
  const dir = genome({
    "SKILL.md": "Start with [the guide](a.md).",
    "a.md": "# Guide\n\nDetails in [b](b.md).",
    "b.md": "# Details\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("non-.md leaves are reachable via skill/ mentions and via md links", () => {
  const dir = genome({
    "SKILL.md": "Apply `./skill/rules.json`; see [the data](fixtures.csv) too.",
    "rules.json": "[]",
    "fixtures.csv": "a,b\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a directory reference marks its whole subtree reachable", () => {
  const dir = genome({
    "SKILL.md": "Worked examples live in `./skill/examples/`.",
    "examples/one.md": "# One\n",
    "examples/two.txt": "two",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a file referenced only inside a fence is an orphan", () => {
  const dir = genome({
    "SKILL.md": "Transcript:\n\n```\ncat skill/notes.md\n```\n",
    "notes.md": "# Fenced-only\n",
  });
  const kinds = checkReferences(dir).broken.map((b) => b.kind);
  assert.deepEqual(kinds, ["orphan"]);
});

test("a file referenced from an ORPHANED md is still an orphan (edges only from reachable files)", () => {
  const dir = genome({
    "SKILL.md": "Nothing referenced.",
    "island.md": "[deep](deep.md)",
    "deep.md": "# Deep\n",
  });
  const orphans = checkReferences(dir).broken.filter((b) => b.kind === "orphan").map((b) => b.file).sort();
  assert.deepEqual(orphans, ["deep.md", "island.md"]);
});

test("reserved top-level names are flagged once (they would be silently dropped)", () => {
  const dir = genome({
    "SKILL.md": "See [g](guide.md).",
    "guide.md": "# G\n",
    "eval/tasks.jsonl": "{}",
    "skill-building/build.py": "pass",
  });
  const r = checkReferences(dir);
  const reserved = r.broken.filter((b) => b.kind === "reserved-name").map((b) => b.file).sort();
  assert.deepEqual(reserved, ["eval", "skill-building"]);
  // nothing under a reserved root is ALSO reported as an orphan
  assert.equal(r.broken.some((b) => b.kind === "orphan"), false);
});

test("nested .git / node_modules are flagged at their segment", () => {
  const dir = genome({
    "SKILL.md": "See [g](sub/guide.md).",
    "sub/guide.md": "# G\n",
    "sub/node_modules/x.js": "x",
  });
  const reserved = checkReferences(dir).broken.filter((b) => b.kind === "reserved-name").map((b) => b.file);
  assert.deepEqual(reserved, ["sub/node_modules"]);
});
