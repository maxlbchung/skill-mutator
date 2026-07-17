import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashTree } from "../scripts/eval/snapshot.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("content-addressed genome directories match the evaluator hash", () => {
  const roots = [path.join(ROOT, "data", "genomes")];
  const runs = path.join(ROOT, "runs");
  if (fs.existsSync(runs)) {
    for (const entry of fs.readdirSync(runs, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(runs, entry.name, "genomes"));
    }
  }
  let checked = 0;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/i.test(entry.name)) continue;
      assert.equal(hashTree(path.join(root, entry.name)), entry.name.toLowerCase(), `${path.join(root, entry.name)} hash mismatch`);
      checked++;
    }
  }
  // Zero is valid in a fresh checkout; when stores exist, every hash-named directory above is checked.
});
