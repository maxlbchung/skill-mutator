// The stateless evaluation core (design §4, Part A). Run ONE skill against ONE suite and RETURN
// per-cell results — NO DB, no kept "sessions", no control-by-default, no regimes, no baseline reuse.
// The loop (loop.js) owns all persistence: it opens the evaluation row + seeds pending cells BEFORE
// calling evaluate(), passes an onCell hook so cells settle live, and scores from the DB after.
//
//   opts: { model, replicates, concurrency, maxTurns, conditions=['skill'],
//           workDir, launcher, onCell, skip=[] }   // skip = cells already 'complete' on resume
//   Returns: { skillHash, suiteId, split, cells: [{ condition, task, replicate,
//              score_sum, total, input_tokens, cache_creation_tokens, cache_read_tokens,
//              output_tokens, steps, status, outcome, tests:[{name,score}] }] }
//
// `outcome` says how the cell ended (scheduler.js classifyBuild). 'failed' means exactly one thing: no
// trustworthy measurement was taken (outcome infra-*) and the cell should run again.
//
// This replaces skill-eval's prepareSession / runBuilds / runTests minus every DB write. Internals
// reuse the copied mechanics: snapshot.js (hash + copy), suite.js (load), cells.js (enumerate),
// scheduler.js (build pump), runner.js (grade). Each cell flows pending → building → grading →
// complete|failed as ONE unit through a concurrency-capped pool (a deliberate divergence from
// skill-eval's sequential grade phase — fine for this single-researcher tool, and it gives the
// dashboard a clean per-cell live status machine).

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { hashTree, copyTree, skillExclude } from "./snapshot.js";
import { loadSuite } from "./suite.js";
import { assemblePrompts } from "./prompts.js";
import { cells as enumerateCells, cellDirName, replicateWidth } from "./cells.js";
import { buildCell, isInfra, runPool } from "./scheduler.js";
import { gradeCell } from "./runner.js";
import { openWorkspace, collectWorkspace, dropStaleWorkspace } from "./workspace.js";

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

// Generate a cell's workspace via the suite's provision hook (run from the suite dir), if any. Returns
// null, or why it failed — which fails just that cell, never the run.
function provisionCell(provision, taskId, workspace, suiteDir, timeoutSec) {
  return new Promise((resolve) => {
    execFile(provision[0], [...provision.slice(1), taskId, workspace], {
      cwd: suiteDir,
      windowsHide: true,
      timeout: Math.max(1, timeoutSec) * 1000,
      encoding: "utf-8",
    }, (err, _out, stderr) => resolve(err ? `${err.message.split("\n")[0]} ${stderr ?? ""}`.trim().slice(0, 300) : null));
  });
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
    agentVersion = null, // the CLI version this evaluation is for; a cell another version answered is not scored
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

  // 3. The cells to run: (condition × task × replicate) minus the ones already complete on a resume. Inputs
  //    are resolved for every task up front, so a suite with a missing fixture fails before any spend.
  const width = replicateWidth(replicates);
  const cfgLike = { matrix: { models: [model], conditions, replicates } };
  const skipKey = new Set(skip.map((s) => `${s.condition}\0${s.task}\0${s.replicate}`));
  const inputsByTask = new Map(suite.tasks.map((t) => [t.id, resolveInputs(suiteDir, t)]));
  const work = enumerateCells(cfgLike, taskIds)
    .filter((c) => !skipKey.has(`${c.condition}\0${c.task}\0${c.replicate}`))
    .map((c) => ({
      condition: c.condition,
      task: c.task,
      replicate: c.replicate,
      cellDir: path.join(workDir, "cells", cellDirName({ model, condition: c.condition, task: c.task, replicate: c.replicate }, width)),
      promptFile: path.join(promptsDir, c.task, `${c.condition}.md`),
    }));

  // A cell's workspace: its task's input files, plus a ./skill/ copy for skill cells (control cells get
  // none — isolation is structural). The suite's answer key is never copied in. Laid out when the cell
  // starts, so the workspaces that exist at any moment are only those in flight.
  async function layOut(c, dir) {
    if (c.condition === "skill") copyTree(skillDir, path.join(dir, "skill"), skillExclude);
    for (const { rel, src } of inputsByTask.get(c.task)) {
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
    return suite.provision ? provisionCell(suite.provision, c.task, dir, suiteDir, provisionTimeoutSec) : null;
  }

  const grade = (c, cellDir, cwd) => gradeCell({ cell: c, cellDir, cwd, runner: suite.runner, evalDir: suiteDir, legacy: suite.legacy, launcher });
  const idOf = (c) => ({ condition: c.condition, task: c.task, replicate: c.replicate });
  const NO_METRICS = { input_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, output_tokens: 0, steps: 0 };
  const failedCell = (c, m, outcome) => {
    onCell({ ...idOf(c), status: "failed", outcome, metrics: m });
    return { ...idOf(c), ...m, score_sum: null, total: null, status: "failed", outcome, tests: [] };
  };
  const gradedCell = (c, m, outcome, g) => {
    onCell({ ...idOf(c), status: "complete", outcome, scoreSum: g.scoreSum, total: g.total, tests: g.tests });
    return { ...idOf(c), ...m, score_sum: g.scoreSum, total: g.total, status: "complete", outcome, tests: g.tests };
  };

  // 4. Run each cell build → grade as one unit through the concurrency pool, firing onCell at every
  //    transition so the loop settles the DB live (and the dashboard animates real status).
  const crashed = []; // cells whose grader crashed twice — judged in step 5
  const results = await runPool(work, concurrency, async (c, i) => {
    let m = NO_METRICS;
    let ws = null;
    try {
      onCell({ ...idOf(c), status: "building" });
      dropStaleWorkspace(c.cellDir);
      resetDir(c.cellDir);
      fs.mkdirSync(c.cellDir, { recursive: true });
      ws = openWorkspace(c.cellDir);
      const provisionError = await layOut(c, ws.dir);
      if (provisionError) return failedCell(c, m, `infra-provision: ${provisionError}`);

      const build = await buildCell({ cellDir: c.cellDir, cwd: ws.dir, promptFile: c.promptFile, model, maxTurns, launcher });
      let { outcome } = build;
      m = {
        input_tokens: build.metrics.input ?? 0,
        cache_creation_tokens: build.metrics.cacheCreation ?? 0,
        cache_read_tokens: build.metrics.cacheRead ?? 0,
        output_tokens: build.metrics.output ?? 0,
        steps: build.metrics.steps ?? 0,
      };
      const ran = build.metrics.agentVersion;
      if (agentVersion && ran && !agentVersion.split(/\s+/).includes(ran)) outcome = `infra-agent-changed: ${ran} answered, the evaluation is for ${agentVersion}`;
      if (isInfra(outcome)) return failedCell(c, m, outcome);
      onCell({ ...idOf(c), status: "grading", outcome, metrics: m });

      const g = await grade(c, c.cellDir, ws.dir);
      if (g.status === "infra") return failedCell(c, m, `infra-grader: ${g.reason}`);
      if (g.status === "crashed") { crashed.push({ c, m, i, reason: g.reason }); return null; }
      return gradedCell(c, m, outcome, g);
    } catch (err) {
      // A worker throw (spawn failure under resource exhaustion, a DB hiccup inside onCell) must STILL
      // settle the cell — if it escaped to runPool's generic { error } result the DB row would sit at
      // 'building' forever and read as "still running" long after the run ended.
      const outcome = `infra-spawn: ${String(err?.message || err).slice(0, 200)}`;
      try { fs.appendFileSync(path.join(c.cellDir, ".failed"), `worker error: ${err?.stack || err}\n`); } catch {}
      try { return failedCell(c, m, outcome); } catch {}
      return { ...idOf(c), ...m, score_sum: null, total: null, status: "failed", outcome, tests: [], error: String(err?.message || err) };
    } finally {
      const lost = ws ? collectWorkspace(ws, c.cellDir) : [];
      if (lost.length) try { fs.appendFileSync(path.join(c.cellDir, "eval.log"), `[workspace] not kept: ${lost.join("; ")}\n`); } catch {}
    }
  });

  // 5. Judge the grader crashes. If the grader works for that task, this deliverable is what broke it and
  //    the cell scores 0 (dropping it would reward output bad enough to crash a grader). If it doesn't —
  //    broken answer key, fixture or interpreter — a 0 would be a lie about the skill. "Works" = it graded
  //    another cell of the task, or failing that, an empty workspace.
  const works = new Map();
  for (const s of skip) works.set(s.task, true);
  for (const r of results) if (r?.status === "complete") works.set(r.task, true);
  for (const { c, m, i, reason } of crashed) {
    if (!works.has(c.task)) works.set(c.task, await probeGrader(c));
    results[i] = works.get(c.task)
      ? gradedCell(c, m, `grader-crash: ${reason}`, { scoreSum: 0, total: 1, tests: [{ name: "grader_completed", score: 0 }] })
      : failedCell(c, m, `infra-grader-unclear: ${reason}; it also fails with no deliverable at all, so the task's grader, answer key or fixture looks broken`);
  }
  async function probeGrader(c) {
    const probeDir = path.join(workDir, "grader-probe");
    let ws = null;
    try {
      fs.mkdirSync(probeDir, { recursive: true });
      ws = openWorkspace(probeDir);
      if (await layOut({ ...c, condition: "control" }, ws.dir)) return false;
      return (await grade(c, probeDir, ws.dir)).status === "complete";
    } catch { return false; } finally {
      try { if (ws) fs.rmSync(ws.root, { recursive: true, force: true }); fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
    }
  }

  return { skillHash, suiteId: suite.suiteId, split: suite.split, cells: results };
}
