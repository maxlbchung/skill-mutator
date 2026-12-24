// ─── SURGICAL EXTRACT from skill-eval ───────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/eval-runner.js @ f5fa677 (2026-06-15). Provenance: SURGICAL EXTRACT —
// `validateResultJson` is taken VERBATIM; the grader spawn is rewritten to drop `db.ingestTests` /
// `db.setCellStatus` and instead RETURN `{ scoreSum, total, tests }` (the orchestrator settles the
// cell via its onCell hook). The grader spawn is routed through the launcher (design §7). Diverges
// from upstream by construction (no DB) — diff `validateResultJson` against upstream on re-sync.
// ────────────────────────────────────────────────────────────────────────────────────────────────

import fs from "node:fs";
import path from "node:path";

// Strict parse of a contract result.json. Throws (→ fail the cell, never clamp) on any
// malformed/missing/NaN/out-of-range score or duplicate name. Returns [{name, score}]. (VERBATIM.)
export function validateResultJson(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`result.json is not valid JSON: ${e.message}`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("result.json must be a JSON object");
  if (!Number.isFinite(obj.schemaVersion)) throw new Error("result.json is missing a numeric schemaVersion");
  if (!Array.isArray(obj.tests)) throw new Error("result.json is missing a tests array");
  if (obj.tests.length === 0) throw new Error("result.json tests array is empty");

  const seen = new Set();
  const tests = [];
  for (const t of obj.tests) {
    if (!t || typeof t !== "object") throw new Error("each test must be an object");
    if (typeof t.name !== "string" || !t.name.trim()) throw new Error("each test needs a non-empty string name");
    if (seen.has(t.name)) throw new Error(`duplicate test name: ${t.name}`);
    seen.add(t.name);
    if (typeof t.score !== "number" || !Number.isFinite(t.score)) {
      throw new Error(`test "${t.name}" score must be a finite number`);
    }
    if (t.score < 0 || t.score > 1) throw new Error(`test "${t.name}" score ${t.score} is outside [0,1]`);
    tests.push({ name: t.name, score: t.score });
  }
  return tests;
}

// Grade ONE built cell: spawn the suite runner THROUGH the launcher from the suite/eval dir, then
// strictly ingest the result.json it writes. Returns one of (failures append their detail to the cell's
// eval.log, files-are-truth for the dashboard drill-down; no DB):
//   { status:'complete', scoreSum, total, tests }
//   { status:'crashed', reason }  no valid result, twice — grading is free, so a transient crash gets a
//                                 second run. Whose fault it is needs the other cells: see evaluate.js.
//   { status:'infra', reason }    the grader says so (exit 3: its answer key, fixture or interpreter is
//                                 broken), or it could not be started at all
// `cwd` is the agent's workspace, handed to the grader. result.json goes to `cellDir`, outside it, and is
// deleted first: a file the agent happened to leave there must never be read as the score.
//   legacy graders take <output-dir> <result>; suite graders take <task-id> <cell-cwd> <result>.
// Backstop only — per-test time limits belong to the suite's grader. Without this, a wedged grader
// (e.g. blocked feeding test input to a stalled solution) hangs its cell forever: no layer above
// gradeCell times the grade phase, and with cells pooled that can stall the whole round.
const GRADE_TIMEOUT_MS = 10 * 60_000;
export const GRADER_INFRA_EXIT = 3;

export async function gradeCell(opts) {
  const first = await gradeOnce(opts);
  return first.status === "crashed" ? gradeOnce(opts) : first;
}

async function gradeOnce({ cell, cellDir, cwd = cellDir, runner, evalDir, legacy, launcher }) {
  const resultPath = path.join(cellDir, "result.json");
  const args = legacy ? [path.join(cwd, "output"), resultPath] : [cell.task, cwd, resultPath];
  fs.rmSync(resultPath, { force: true });

  const { code, stdout, stderr, timedOut, spawnError } = await launcher.run(runner[0], [...runner.slice(1), ...args], {
    cwd: evalDir,
    binds: [cwd, cellDir],
    timeoutMs: GRADE_TIMEOUT_MS,
  });

  try {
    if (spawnError) throw new Error(`grader could not start: ${spawnError}`);
    if (code === GRADER_INFRA_EXIT) throw new Error(`grader reported broken infrastructure (exit ${code}): ${stderr.trim().slice(-300)}`);
    if (timedOut) throw new Error(`grader killed by ${GRADE_TIMEOUT_MS / 60_000}m backstop timeout`);
    if (!fs.existsSync(resultPath)) throw new Error(`runner exited ${code} without writing result.json`);
    const tests = validateResultJson(fs.readFileSync(resultPath, "utf-8"));
    const scoreSum = tests.reduce((a, t) => a + t.score, 0);
    return { status: "complete", scoreSum, total: tests.length, tests };
  } catch (e) {
    try {
      fs.appendFileSync(
        path.join(cellDir, "eval.log"),
        `[ingest failed] ${e.message}\n--- runner exit ${code} ---\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`
      );
    } catch {}
    return { status: spawnError || code === GRADER_INFRA_EXIT ? "infra" : "crashed", reason: e.message };
  }
}
