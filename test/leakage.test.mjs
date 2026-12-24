// Nothing about a validation or test TASK may reach the mutator: not an id, not a prompt or input row, not a
// suite name or path. Runs the real loop on the fakes and reads back everything it staged for every mutate.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadSuite } from "../scripts/eval/suite.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
const suite = (name) => {
  const dir = path.join(ROOT, "demo", "suites", name);
  return { ids: loadSuite(dir).tasks.map((t) => t.id), lines: files(path.join(dir, "fixtures")).flatMap((f) => fs.readFileSync(f, "utf-8").split(/\r?\n/)).map((l) => l.trim()).filter((l) => l.length > 8) };
};

for (const strategy of ["branching", "population"]) test(`${strategy}: no validation or test task leaks into what the mutator is given`, () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "leakage-"));
  const r = spawnSync(process.execPath, ["run.mjs", "--no-serve", "--suite", "clean-train", "--val", "clean-val", "--holdout", "clean-test", "--rounds", "2", "--replicates", "1", "--strategy", strategy, "--meta-skill-every", "1", "--solve", "--data-dir", data],
    { cwd: ROOT, encoding: "utf-8", timeout: 240_000 });
  assert.equal(r.status, 0, r.stdout.slice(-2000) + r.stderr.slice(-2000));

  const work = path.join(data, "mutator-work");
  const seen = files(work);
  const rel = seen.map((f) => path.relative(work, f).split(path.sep).join("/"));
  for (const want of [/^round-2\.c0\/briefing\.md$/, /^round-2\.c0\/evidence\/current\/INDEX\.md$/, /^round-2\.c0\/history\/ledger\.md$/, /^round-2\.c0\/tasks\//, /^round-2\.c0\/solve\//, /^meta-r1\.history\.md$/]) {
    assert.ok(rel.some((p) => want.test(p)), `the run staged ${want}`);
  }

  const train = suite("clean-train");
  const held = ["clean-val", "clean-test"].map(suite);
  const ids = held.flatMap((s) => s.ids).filter((id) => !train.ids.includes(id));
  const known = new Set(train.lines);
  const rows = [...new Set(held.flatMap((s) => s.lines))].filter((l) => !known.has(l));
  assert.ok(ids.length > 0 && rows.length > 0, "the demo suites can tell a leak apart");
  const idRe = new RegExp(`(?<![\\w-])(?:${ids.join("|")})(?![\\w-])`);
  const leak = (f) => {
    const text = fs.readFileSync(f, "utf-8");
    return idRe.exec(text)?.[0] ?? /clean-(?:val|test)/.exec(text)?.[0] ?? rows.find((row) => text.includes(row)) ?? null;
  };
  assert.deepEqual(seen.map((f, i) => [rel[i], leak(f)]).filter(([, l]) => l), []);
  // control: the same check does fire on the validation cells of this very run
  assert.ok(files(path.join(data, "evals")).some(leak), "the check can see a leak");
  fs.rmSync(data, { recursive: true, force: true });
});
