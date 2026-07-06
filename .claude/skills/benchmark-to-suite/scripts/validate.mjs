// Validate suites through the harness's own loader — the same code loop.js uses.
//
//   node validate.mjs <suite-dir> [<suite-dir> ...]
//
// Checks per suite: suite.md parses (name/split/runner), tasks.jsonl parses with valid ids,
// the runner script exists, every task's declared inputs resolve to fixture files, and no
// input filename looks like an answer key leaking to the model. Exits non-zero on failure.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");
const { loadSuite } = await import(pathToFileURL(path.join(root, "scripts", "eval", "suite.js")).href);

const LEAKY = /^(tests?\.json|expected\.json|solution\.|answer[-_.]?key)/i;

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error("usage: node validate.mjs <suite-dir> [<suite-dir> ...]");
  process.exit(1);
}

let failed = false;
for (const dirArg of dirs) {
  const dir = path.resolve(dirArg);
  try {
    const s = loadSuite(dir);
    const problems = [];
    if (!s.suiteId) problems.push("suite.md has no name");
    if (!s.split) problems.push("suite.md has no split");
    if (!fs.existsSync(path.join(dir, s.runner[1] ?? ""))) problems.push(`runner script ${s.runner[1]} missing`);
    for (const t of s.tasks) {
      for (const rel of t.inputs) {
        if (!fs.existsSync(path.join(dir, "fixtures", t.id, rel)) && !fs.existsSync(path.join(dir, rel))) {
          problems.push(`${t.id}: input "${rel}" does not resolve`);
        }
        if (LEAKY.test(rel)) problems.push(`${t.id}: input "${rel}" looks like an answer key — grader files must not be inputs`);
      }
      if (!t.required.length) problems.push(`${t.id}: no required deliverables`);
    }
    if (problems.length) {
      failed = true;
      console.error(`✗ ${s.suiteId ?? dirArg}:`);
      for (const p of problems) console.error(`    ${p}`);
    } else {
      console.log(`✓ ${s.suiteId} (${s.split}) — ${s.tasks.length} tasks, runner ${JSON.stringify(s.runner)}`);
    }
  } catch (e) {
    failed = true;
    console.error(`✗ ${dirArg}: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
