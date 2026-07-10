// The stateless evaluation core (design §4, Part A). Run ONE skill against ONE suite and RETURN
// per-cell results — NO DB, no kept "sessions", no control-by-default, no regimes, no baseline reuse.
// The loop (loop.js) owns all persistence: it opens the evaluation row + seeds pending cells BEFORE
// calling evaluate(), passes an onCell hook so cells settle live, and scores from the DB after.
//
//   opts: { model, replicates, concurrency, maxTurns, conditions=['skill'],
//           workDir, launcher, onCell, skip=[] }   // skip = cells already 'complete' on resume
//   Returns: { skillHash, suiteId, split, cells: [{ condition, task, replicate,
//              score_sum, total, input_tokens, cache_creation_tokens, cache_read_tokens,
//              output_tokens, steps, status, tests:[{name,score}] }] }
//
// This replaces skill-eval's prepareSession / runBuilds / runTests minus every DB write. Internals
// reuse the copied mechanics: snapshot.js (hash + copy), suite.js (load), cells.js (enumerate),
// scheduler.js (build pump), runner.js (grade). Each cell flows pending → building → grading →
// complete|failed as ONE unit through a concurrency-capped pool (a deliberate divergence from
// skill-eval's sequential grade phase — fine for this single-researcher tool, and it gives the
// dashboard a clean per-cell live status machine).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hashTree, copyTree, skillExclude } from "./snapshot.js";
import { loadSuite } from "./suite.js";
import { assemblePrompts } from "./prompts.js";
import { cells as enumerateCells, cellDirName, replicateWidth } from "./cells.js";
import { buildCell, runPool } from "./scheduler.js";
import { gradeCell } from "./runner.js";

// Clear a cell dir for a (re-)run. On Windows, rmSync fails with EPERM when ANY process's current
// working directory sits inside the tree (a user shell inspecting the cell, an orphaned agent) — the
// dir NODE can't be unlinked, but its contents still can. Fall back to emptying the dir entry by entry
// (retrying the stubborn dir husks with force) so the cell restarts clean instead of crashing the loop.
function resetDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; } // vanished between the two calls — fine
  for (const name of entries) {
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch {}
  }
}

// Resolve a task's declared input files: scoped fixtures/<task>/<rel>, else the legacy eval root <rel>.
function resolveInputs(suiteDir, task) {
  const list = [];
  for (const rel of task.inputs || []) {
    const scoped = path.join(suiteDir, "fixtures", task.id, rel);
    const rooted = path.join(suiteDir, rel);
    const src = fs.existsSync(scoped) ? scoped : fs.existsSync(rooted) ? rooted : null;
    if (!src) {
      throw new Error(`task "${task.id}" declares input "${rel}" but neither fixtures/${task.id}/${rel} nor ${rel} exists in ${suiteDir}`);
    }
    list.push({ rel, src });
  }
  return list;
}

// Generate a cell's cwd via the suite's provision hook (run from the suite dir), if any. A failure
// fails just that cell (writes .failed), never the run. (Carried over from session.js's provisionCell.)
function provisionCell(provision, taskId, cellDir, suiteDir, timeoutSec) {
  let res;
  try {
    res = spawnSync(provision[0], [...provision.slice(1), taskId, cellDir], {
      cwd: suiteDir,
      windowsHide: true,
      timeout: Math.max(1, timeoutSec) * 1000,
      encoding: "utf-8",
    });
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  if (res.error) return { ok: false, reason: `${res.error.message}\n${res.stderr ?? ""}` };
  if (res.status !== 0) return { ok: false, reason: `provision exited ${res.status}\n${res.stderr ?? ""}` };
  return { ok: true };
}

export async function evaluate(skillDir, suiteDir, opts = {}) {
  const {
    model,
    replicates,
    concurrency = 6,
    maxTurns = 50,
    conditions = ["skill"],
    workDir,
    launcher,
    onCell = () => {},
    skip = [],
    provisionTimeoutSec = 600,
  } = opts;

  if (!fs.existsSync(path.join(skillDir, "SKILL.md"))) throw new Error(`no SKILL.md in skill dir: ${skillDir}`);
  if (!workDir) throw new Error("evaluate(): opts.workDir is required");
  if (!launcher) throw new Error("evaluate(): opts.launcher is required");

  // 1. Hash the (already-clean) genome → skillHash; load the suite.
  const skillHash = hashTree(skillDir);
  const suite = loadSuite(suiteDir);
  const taskIds = suite.tasks.map((t) => t.id);
  const taskById = new Map(suite.tasks.map((t) => [t.id, t]));

  // 2. Per-(task,condition) prompts from the immutable genome (skill body constant; task block per
  //    task). Written once under workDir/prompts/<task>/<condition>.md; every replicate cell points
  //    at the same bytes (builds launch from exactly these).
  const promptsDir = path.join(workDir, "prompts");
  for (const t of suite.tasks) {
    const dir = path.join(promptsDir, t.id);
    fs.mkdirSync(dir, { recursive: true });
    const assembled = assemblePrompts({ skillDir, evalSpec: t });
    for (const c of conditions) fs.writeFileSync(path.join(dir, `${c}.md`), assembled[c] ?? assembled.control);
  }

  // 3. Lay out the transient cell dirs over (condition × task × replicate). Skill cells get a per-cell
  //    ./skill/ copy; control cells get none (isolation is structural). Every cell gets its task's
  //    input files in cwd; the suite's answer key (suiteDir) is never copied in.
  const width = replicateWidth(replicates);
  const cfgLike = { matrix: { models: [model], conditions, replicates } };
  const allCells = enumerateCells(cfgLike, taskIds).map((c) => ({
    condition: c.condition,
    task: c.task,
    replicate: c.replicate,
    dir: cellDirName({ model, condition: c.condition, task: c.task, replicate: c.replicate }, width),
  }));

  const skipKey = new Set(skip.map((s) => `${s.condition}\0${s.task}\0${s.replicate}`));
  const cellsDir = path.join(workDir, "cells");
  const inputsByTask = new Map(suite.tasks.map((t) => [t.id, resolveInputs(suiteDir, t)]));

  const work = []; // cells to actually run (not skipped on resume)
  for (const c of allCells) {
    if (skipKey.has(`${c.condition}\0${c.task}\0${c.replicate}`)) continue;
    const cellDir = path.join(cellsDir, c.dir);
    resetDir(cellDir);
    fs.mkdirSync(cellDir, { recursive: true });
    if (c.condition === "skill") copyTree(skillDir, path.join(cellDir, "skill"), skillExclude);
    for (const { rel, src } of inputsByTask.get(c.task)) {
      const dest = path.join(cellDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    if (suite.provision) {
      const res = provisionCell(suite.provision, c.task, cellDir, suiteDir, provisionTimeoutSec);
      if (!res.ok) fs.writeFileSync(path.join(cellDir, ".failed"), `provision failed: ${res.reason}\n`);
    }
    work.push({ ...c, cellDir, promptFile: path.join(promptsDir, c.task, `${c.condition}.md`) });
  }

  // 4. Run each cell build → grade as one unit through the concurrency pool, firing onCell at every
  //    transition so the loop settles the DB live (and the dashboard animates real status).
  const results = await runPool(work, concurrency, async (c) => {
    const id = { condition: c.condition, task: c.task, replicate: c.replicate };
    try {
      onCell({ ...id, status: "building" });

      const { status: buildStatus, metrics } = await buildCell({
        cellDir: c.cellDir,
        promptFile: c.promptFile,
        model,
        maxTurns,
        launcher,
      });
      const m = {
        input_tokens: metrics.input ?? 0,
        cache_creation_tokens: metrics.cacheCreation ?? 0,
        cache_read_tokens: metrics.cacheRead ?? 0,
        output_tokens: metrics.output ?? 0,
        steps: metrics.steps ?? 0,
      };
      if (buildStatus === "failed") {
        onCell({ ...id, status: "failed", metrics: m });
        return { ...id, ...m, score_sum: null, total: null, status: "failed", tests: [] };
      }
      onCell({ ...id, status: "grading", metrics: m });

      const grade = await gradeCell({
        cell: c,
        cellDir: c.cellDir,
        runner: suite.runner,
        evalDir: suiteDir,
        legacy: suite.legacy,
        launcher,
      });
      if (grade.status !== "complete") {
        onCell({ ...id, status: "failed" });
        return { ...id, ...m, score_sum: null, total: null, status: "failed", tests: [] };
      }
      onCell({ ...id, status: "complete", scoreSum: grade.scoreSum, total: grade.total, tests: grade.tests });
      return { ...id, ...m, score_sum: grade.scoreSum, total: grade.total, status: "complete", tests: grade.tests };
    } catch (err) {
      // A worker throw (spawn failure under resource exhaustion, a grader crash, a DB hiccup inside
      // onCell) must STILL settle the cell — if it escaped to runPool's generic { error } result the
      // DB row would sit at 'building' forever and read as "still running" long after the run ended.
      try { fs.appendFileSync(path.join(c.cellDir, ".failed"), `worker error: ${err?.stack || err}\n`); } catch {}
      try { onCell({ ...id, status: "failed" }); } catch {}
      return {
        ...id,
        input_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, output_tokens: 0, steps: 0,
        score_sum: null, total: null, status: "failed", tests: [], error: String(err?.message || err),
      };
    }
  });

  return { skillHash, suiteId: suite.suiteId, split: suite.split, cells: results };
}
