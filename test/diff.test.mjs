// unifiedDiff / diffGenomes: the briefing's "what did this attempt actually change" evidence.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unifiedDiff, diffGenomes } from "../scripts/diff.js";

function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test("unifiedDiff of equal texts is empty", () => {
  assert.equal(unifiedDiff("a\nb\n", "a\nb\n"), "");
});

test("unifiedDiff shows a changed line with context and hunk header", () => {
  const d = unifiedDiff("one\ntwo\nthree\nfour\n", "one\ntwo!\nthree\nfour\n");
  assert.match(d, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m);
  assert.match(d, /^-two$/m);
  assert.match(d, /^\+two!$/m);
  assert.match(d, /^ one$/m); // context line
});

test("unifiedDiff separates distant changes into hunks", () => {
  const a = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");
  const b = a.replace("line2", "LINE2").replace("line27", "LINE27");
  const d = unifiedDiff(a, b);
  assert.equal(d.split("\n").filter((l) => l.startsWith("@@")).length, 2);
});

test("diffGenomes covers changed, added, and removed files", () => {
  const a = tree({ "SKILL.md": "alpha\nbeta\n", "gone.md": "bye\n" });
  const b = tree({ "SKILL.md": "alpha\nBETA\n", "new.md": "hi\n" });
  const d = diffGenomes(a, b);
  assert.match(d, /--- a\/SKILL\.md/);
  assert.match(d, /\+BETA/);
  assert.match(d, /--- a\/gone\.md\n\+\+\+ \/dev\/null/);
  assert.match(d, /--- \/dev\/null\n\+\+\+ b\/new\.md/);
});

test("diffGenomes of identical trees (or a missing dir) is empty", () => {
  const a = tree({ "SKILL.md": "same\n" });
  const b = tree({ "SKILL.md": "same\n" });
  assert.equal(diffGenomes(a, b), "");
  assert.equal(diffGenomes(a, path.join(a, "no-such-dir")), "");
});

test("diffGenomes truncates at maxLines", () => {
  const a = tree({ "SKILL.md": Array.from({ length: 200 }, (_, i) => `a${i}`).join("\n") });
  const b = tree({ "SKILL.md": Array.from({ length: 200 }, (_, i) => `b${i}`).join("\n") });
  const d = diffGenomes(a, b, { maxLines: 20 });
  assert.equal(d.split("\n").length, 21); // 20 + the truncation notice
  assert.match(d, /diff truncated at 20 lines/);
});
