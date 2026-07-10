// Structural leak containment (Windows Job Objects) — the primary defense against the 2026-07-08
// failure class (an agent's Bash-timeout-orphaned `python solution.py` growing 18.7 GB of commit
// until an eval's spawn burst crashed en masse). The launcher (sandbox/none.js) calls guardPid()
// right after every spawn; a tiny native guard (jobguard.cs) then assigns that pid to a fresh Job
// Object with:
//   - KILL_ON_JOB_CLOSE: every descendant the target ever creates is a job member (orphaning
//     changes a process's parent, never its job); the guard holds the only handle and exits when
//     the target exits, so the kernel reaps any survivor — an orphan CANNOT outlive its cell.
//   - JOB_MEMORY commit cap (default 8 GB/tree, SKILL_EVAL_JOBGUARD_MAX_MB): enforced by the
//     kernel at allocation time — a runaway gets failed allocations at the cap instantly; there is
//     no polling window in which it can exhaust the host.
//
// Zero-dependency build: compiled ONCE from jobguard.cs with the .NET Framework's own csc.exe
// (present on every Windows 10/11 box), cached in the OS temp dir keyed by the source hash — a
// source edit recompiles, otherwise reuse. When the guard is unavailable (SKILL_EVAL_JOBGUARD=0,
// csc missing, compile/assign failure) callers degrade to the polling watchdog in scripts/reap.js
// (loop.js/test-run.js check jobGuardExe() at startup) — detection instead of prevention, but
// never unprotected.
//
// Race note: descendants spawned in the few ms BEFORE assignment are not captured; in practice the
// supervisor takes seconds before claude runs anything, and the run-start sweep (reap.js) is the
// backstop for anything that slips.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SRC_PATH = fileURLToPath(new URL("./jobguard.cs", import.meta.url));
const CSC_CANDIDATES = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
];
const DEFAULT_MAX_MB = Number(process.env.SKILL_EVAL_JOBGUARD_MAX_MB) || 8192;

let cachedExe; // undefined = not yet resolved · null = unavailable · string = compiled exe path

// Resolve (compiling if needed) the guard exe. Returns the path, or null when guarding is
// unavailable/disabled — resolved once per process; failures log once and never throw.
export function jobGuardExe({ log = (m) => console.log(m) } = {}) {
  if (cachedExe !== undefined) return cachedExe;
  if (process.platform !== "win32" || process.env.SKILL_EVAL_JOBGUARD === "0") return (cachedExe = null);
  try {
    const src = fs.readFileSync(SRC_PATH, "utf-8");
    const hash = crypto.createHash("sha256").update(src).digest("hex").slice(0, 16);
    const exe = path.join(os.tmpdir(), "skill-mutator-jobguard", `jobguard-${hash}.exe`);
    if (!fs.existsSync(exe)) {
      fs.mkdirSync(path.dirname(exe), { recursive: true });
      const csc = CSC_CANDIDATES.find((p) => fs.existsSync(p));
      if (!csc) throw new Error("csc.exe not found (.NET Framework 4.x)");
      const res = spawnSync(csc, ["/nologo", "/optimize", "/target:exe", `/out:${exe}`, SRC_PATH], {
        encoding: "utf-8",
        timeout: 60000,
        windowsHide: true,
      });
      if (res.error) throw res.error;
      if (res.status !== 0 || !fs.existsSync(exe)) {
        throw new Error(`csc failed (exit ${res.status}): ${(res.stdout || res.stderr || "").trim().slice(0, 400)}`);
      }
      log(`  jobguard compiled → ${exe}`);
    }
    return (cachedExe = exe);
  } catch (e) {
    log(`  ⚠ jobguard unavailable (${e.message}) — leak containment degrades to the polling watchdog (reap.js)`);
    return (cachedExe = null);
  }
}

// Put an already-spawned pid (and every descendant it will ever create) under a kill-on-close,
// commit-capped Job Object. Fire-and-forget: returns the guard child (or null when unavailable);
// the guard exits on its own when the target exits. Exit 3 (target already gone) is a benign race
// and stays silent; any other non-zero exit is logged once — it means this tree is running
// unguarded (the polling watchdog is the remaining net).
export function guardPid(pid, { maxMB = DEFAULT_MAX_MB, log = (m) => console.log(m) } = {}) {
  const exe = jobGuardExe({ log });
  if (!exe || !pid) return null;
  try {
    const guard = spawn(exe, [String(pid), String(maxMB)], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "";
    guard.stderr.on("data", (d) => (err += d));
    guard.on("exit", (code) => {
      if (code !== 0 && code !== 3) log(`  ⚠ jobguard(pid ${pid}) exit ${code}: ${err.trim().slice(0, 200)} — tree ran unguarded`);
    });
    guard.on("error", () => {});
    return guard;
  } catch {
    return null;
  }
}

// Test seam: forget the resolved exe so a test can exercise the resolve/compile path again.
export function _resetJobGuardCache() {
  cachedExe = undefined;
}
