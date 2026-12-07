// Regression tests for the eval-side audit fixes:
//   - gradeCell never ingests a result.json the grader did not write (agent-planted / leftover),
//   - resuming a partial eval re-runs failed cells of conditions the new request didn't name,
//   - the "none" launcher waits for stdio to drain but an orphan holding the pipe can't wedge it,
//   - suite-contract rejects drive-relative / ADS input paths,
//   - test-run pins the seed-ref lookup to the run's own train fingerprint.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

process.env.SKILL_EVAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "audit-eval-"));
process.env.SKILL_EVAL_CLAUDE_BIN = path.join(ROOT, "fakes", "fake-claude.mjs");
process.env.SKILL_EVAL_REAP = "0";

const { gradeCell } = await import("../scripts/eval/runner.js");
const { createLauncher } = await import("../scripts/sandbox/none.js");
const { validateLoadedSuite } = await import("../scripts/suite-contract.js");
const { seedTrainFingerprint } = await import("../scripts/test-run.js");
const { openDb } = await import("../scripts/db.js");
const { commitGenome } = await import("../scripts/genome.js");
const { makeEvaluator } = await import("../scripts/evaluator.js");
const { makeLauncher } = await import("../scripts/sandbox/index.js");
const { loadSuite } = await import("../scripts/eval/suite.js");
const { loadConfig, DB_PATH } = await import("../scripts/config.js");

test("gradeCell: a result.json the grader did not write is never ingested", async () => {
  const cellDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-grade-"));
  // The build agent (cwd = cellDir) planted a perfect verdict; the grader then crashes without writing.
  fs.writeFileSync(path.join(cellDir, "result.json"), JSON.stringify({ schemaVersion: 1, tests: [{ name: "t", score: 1 }] }));
  const launcher = { run: async () => ({ code: 1, stdout: "", stderr: "grader crashed", timedOut: false }) };
  const res = await gradeCell({ cell: { task: "t1" }, cellDir, runner: ["x"], evalDir: cellDir, legacy: false, launcher });
  assert.equal(res.status, "failed");
});

test("none launcher: an orphan holding stdout open cannot wedge run() past the drain grace", async () => {
  const L = createLauncher();
  const t0 = Date.now();
  const script =
    "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 8000)'], { stdio: 'inherit' }).unref();" +
    "process.stdout.write('LAST\\n');";
  const r = await L.run(process.execPath, ["-e", script]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /LAST/);
  assert.ok(Date.now() - t0 < 6000, `resolved in ${Date.now() - t0}ms`);
});

test("suite-contract: drive-relative and ADS input paths are rejected", () => {
  const mk = (inputs) => ({ legacy: true, tasks: [{ id: "t1", inputs, required: [], elements: [] }] });
  for (const bad of ["C:x.csv", "a.csv:secret", "C:\\x.csv", "../x.csv"]) {
    assert.throws(() => validateLoadedSuite(mk([bad]), "d"), /relative path within the cell/, bad);
  }
  assert.doesNotThrow(() => validateLoadedSuite(mk(["sub/x.csv"]), "d"));
});

test("seedTrainFingerprint reads the run's own train fingerprint (undefined for legacy rows)", () => {
  assert.equal(seedTrainFingerprint({ suite: "s", suite_fingerprints: JSON.stringify({ s: "fp1", v: "fp2" }) }), "fp1");
  assert.equal(seedTrainFingerprint({ suite: "s", suite_fingerprints: null }), undefined);
  assert.equal(seedTrainFingerprint({ suite: "s", suite_fingerprints: "{bad" }), undefined);
});

test("resume: a partial eval's failed cells of an UNrequested condition re-run and the eval heals", async () => {
  const cfg = { ...loadConfig(), minEvalCompleteness: 0 };
  const suiteDir = path.join(ROOT, "demo", "suites", "clean-train");
  const suite = { dir: suiteDir, ...loadSuite(suiteDir) };
  const seedHash = commitGenome(path.join(ROOT, "demo", "seed-skill-clean")).hash;
  const MODEL = "claude-haiku-4-5-20251001";
  const db = openDb(DB_PATH);
  const real = makeLauncher({ ...cfg, sandbox: "none" });
  // Control builds crash; skill builds run the fake for real.
  const flaky = {
    mode: "none",
    run: async (cmd, args, opts) => {
      if (args.some((a) => String(a).includes("__control__"))) throw new Error("spawn EAGAIN");
      return real.run(cmd, args, opts);
    },
  };
  const first = makeEvaluator({ db, cfg, launcher: flaky, models: [MODEL], replicates: 1, concurrency: 3, maxTurns: 5, keep: true });
  const evalId = await first.ensureEvaluated(seedHash, suite, MODEL, ["skill", "control"]);
  assert.equal(db.evaluationById(evalId).status, "partial");

  // Later request names only 'skill' (e.g. the incumbent re-score on resume).
  const good = makeEvaluator({ db, cfg, launcher: real, models: [MODEL], replicates: 1, concurrency: 3, maxTurns: 5, keep: true });
  const again = await good.ensureEvaluated(seedHash, suite, MODEL, ["skill"]);
  assert.equal(again, evalId, "resumed in place");
  assert.equal(db.evaluationById(evalId).status, "complete", "control cells re-ran and the eval healed");
  assert.ok(db.cellsFor(evalId).every((c) => c.status === "complete"));
  db.close();
});
