// Leaked-process reaper (Windows). The failure it prevents (observed 2026-07-08, run
// 1ae925a825b04bcf): a build agent tests its program with `python output/solution.py` via its Bash
// tool; the Bash timeout kills the shell but a Windows kill is single-process (no process groups,
// no job object anywhere in the chain), so the python grandchild survives — and the supervisor's
// end-of-build `taskkill /F /T` can't reach it either, because /T walks LIVE parent links and the
// orphan's parent is dead. Unobserved and uncapped, the runaway accumulated 18.7 GB of commit over
// hours until the next concurrent spawn burst (an eval's N-way `claude -p` fan-out) crashed en
// masse with NTSTATUS codes (0xC000012D = STATUS_COMMITMENT_LIMIT).
//
// A process is killed only when it is ATTRIBUTABLE to eval work — a python interpreter
// (python/pythonw/py) whose command line references `solution.py`, an agent's temp workspace
// (eval/workspace.js), or an absolute path under the data dir — so the dashboard server, Claude Code sessions, and unrelated user python are never
// touched. An attributable process dies when EITHER:
//   - it is ORPHANED: its parent pid is gone, or the pid was reused (the "parent" started after
//     the child). Every legitimately-running eval process has a live parent chain (loop →
//     supervisor → claude → shell), so an attributable orphan is by construction a leak; or
//   - it is OVER THE COMMIT CAP (default 4 GB, SKILL_EVAL_REAP_MAX_MB): killed even with a live
//     parent. No legitimate solution/grader run in this harness needs that much — a runaway that
//     would demolish the host mid-phase must not get to wait for its Bash timeout to orphan it.
//
// ROLE (since the job-object guards landed): BACKSTOP, not primary. The primary containment is
// structural — every launcher spawn lives in a kill-on-close, commit-capped Windows Job Object
// (sandbox/jobguard.js), which makes orphan survival and unbounded growth impossible for guarded
// trees. This sweep remains for what guards cannot cover: leaks that PREDATE the current run (one
// sweep at loop/test-run start), the battlefield-clearing before an eval's failed-cell retry
// (evaluator.js runAndSettle), and the CONTINUOUS ~30 s watchdog (startReapWatchdog) that loop.js/
// test-run.js start ONLY when the guard is unavailable (SKILL_EVAL_JOBGUARD=0, csc missing,
// compile failure) — detection instead of prevention, but never unprotected.
//
// Node processes are deliberately NOT reaped even when orphaned: the detached dashboard server
// (/api/restart self-respawn) is a legitimate orphan, and the known leak vector is python.
//
// SKILL_EVAL_REAP=0 disables sweeps and watchdog (test/ops seam). Non-Windows: no-op (this repo is
// Windows-only by design).

import { spawnSync } from "node:child_process";
import { DATA_DIR } from "./config.js";
import { WORKSPACE_RX } from "./eval/workspace.js";

const INTERPRETER_RX = /^(python|pythonw|py)(\.exe)?$/i;
const LEAK_PATTERNS = [/solution\.py/i, WORKSPACE_RX];
const DEFAULT_MAX_BYTES = (Number(process.env.SKILL_EVAL_REAP_MAX_MB) || 4096) * 1024 * 1024;
const WATCHDOG_INTERVAL_MS = Number(process.env.SKILL_EVAL_REAP_INTERVAL_MS) || 30_000;

// Pure decision core (unit-tested without spawning anything). `procs` is a full process snapshot:
// [{ pid, ppid, name, cmd, started, commit }] where `started` is a monotonic-comparable creation
// stamp (Win32_Process CreationDate ticks) and `commit` is the process's commit charge in bytes.
// Returns the processes to kill, each tagged with a `reason` ('orphaned' | 'over-cap').
export function pickVictims(procs, { patterns = LEAK_PATTERNS, roots = [], maxBytes = null } = {}) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const lowRoots = roots.filter(Boolean).map((r) => String(r).toLowerCase());
  const attributable = (p) => {
    if (!INTERPRETER_RX.test(p.name ?? "")) return false;
    const cmd = p.cmd ?? ""; // no CommandLine (access denied) → cannot attribute → never kill
    if (patterns.some((rx) => rx.test(cmd))) return true;
    const low = cmd.toLowerCase();
    return lowRoots.some((r) => low.includes(r) || low.includes(r.replaceAll("\\", "/")));
  };
  const isOrphan = (p) => {
    const parent = byPid.get(p.ppid);
    if (!parent) return true; // parent pid gone entirely
    // PID reuse: the row wearing the parent's pid started AFTER the child → the real parent died.
    return parent.started != null && p.started != null && parent.started > p.started;
  };
  const victims = [];
  for (const p of procs) {
    if (!attributable(p)) continue;
    if (isOrphan(p)) victims.push({ ...p, reason: "orphaned" });
    else if (maxBytes != null && p.commit != null && p.commit > maxBytes) victims.push({ ...p, reason: "over-cap" });
  }
  return victims;
}

// One CIM snapshot of every process → [{ pid, ppid, name, cmd, started, commit }]. Throws on
// failure (caller degrades to a logged skip — a failed sweep must never fail the run).
export function snapshotProcesses() {
  const script =
    "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ " +
    "pid = [int64]$_.ProcessId; ppid = [int64]$_.ParentProcessId; name = $_.Name; cmd = $_.CommandLine; " +
    "started = if ($_.CreationDate) { [int64]$_.CreationDate.Ticks } else { $null }; " +
    "commit = if ($_.PageFileUsage -ne $null) { [int64]$_.PageFileUsage * 1024 } else { $null } } } | ConvertTo-Json -Compress";
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf-8",
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0 || !res.stdout) throw new Error(`process snapshot failed (exit ${res.status})`);
  const parsed = JSON.parse(res.stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

// Sweep + kill (orphans always; over-cap runaways when maxBytes is set — it is by default).
// Returns the victims (possibly empty). Never throws.
export function reapOrphans({ roots = [DATA_DIR], maxBytes = DEFAULT_MAX_BYTES, log = (m) => console.log(m) } = {}) {
  if (process.platform !== "win32") return [];
  if (process.env.SKILL_EVAL_REAP === "0") return [];
  let procs;
  try {
    procs = snapshotProcesses();
  } catch (e) {
    log(`  leak sweep skipped: ${e.message}`);
    return [];
  }
  const victims = pickVictims(procs, { roots, maxBytes });
  for (const v of victims) {
    const gb = v.commit != null ? ` · ${(v.commit / 1024 ** 3).toFixed(1)} GB commit` : "";
    log(`  ⚠ reaping ${v.reason} ${v.name} (pid ${v.pid}${gb}): ${(v.cmd ?? "").slice(0, 160)}`);
    // /T takes the victim's own children with it (a solution.py that spawned workers).
    try { spawnSync("taskkill", ["/F", "/T", "/PID", String(v.pid)], { stdio: "ignore", timeout: 15000, windowsHide: true }); } catch {}
  }
  return victims;
}

// The continuous guard: sweep every intervalMs for the caller's whole lifetime, so a runaway born
// MID-phase (agent's test run still attached, or freshly orphaned inside a long eval) is killed
// within ~one tick instead of growing until the next phase boundary. The timer is unref'd — it
// never keeps the process alive — and each tick costs one ~0.5-1 s process snapshot. Returns stop().
export function startReapWatchdog({ intervalMs = WATCHDOG_INTERVAL_MS, roots = [DATA_DIR], maxBytes = DEFAULT_MAX_BYTES, log = (m) => console.log(m) } = {}) {
  if (process.platform !== "win32" || process.env.SKILL_EVAL_REAP === "0") return () => {};
  const timer = setInterval(() => reapOrphans({ roots, maxBytes, log }), Math.max(5000, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}
