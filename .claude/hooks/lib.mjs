// Shared plumbing for the project hooks: discover mutator.db stores, read run status (read-only),
// probe the dashboard, and (best-effort) find live loop processes. Used by run-status.mjs (SessionStart
// + manual CLI), guard.mjs (PreToolUse), and post-edit.mjs (PostToolUse). Everything here must be
// crash-proof and fast — a hook that throws or hangs degrades every tool call.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf-8")) ?? {};
  } catch {
    return {};
  }
}

export function loadPort() {
  return loadConfig().port ?? 5210;
}

// Mirror server.js discoverStores(): data/ (legacy root store), data/<name>/ (the multi-store home —
// data/ is a CONTAINER of stores since 2026-07-18), config.json dataDir (the ACTIVE store), the root,
// runs/*, any direct child dir with a mutator.db, plus SKILL_EVAL_DATA_DIR. A store is any mutator.db
// file. Missing data/<name>/ was how run-status reported IDLE over a live run in data/suites-v2
// (2026-07-18) — if server.js's discovery changes again, change this with it.
export function discoverStores() {
  const found = new Map();
  const add = (p) => {
    try {
      const abs = path.resolve(p);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) found.set(abs, abs);
    } catch {}
  };
  add(path.join(ROOT, "data", "mutator.db"));
  add(path.join(ROOT, "mutator.db"));
  const dataDir = loadConfig().dataDir;
  if (dataDir) add(path.join(path.resolve(ROOT, dataDir), "mutator.db"));
  if (process.env.SKILL_EVAL_DATA_DIR) add(path.join(process.env.SKILL_EVAL_DATA_DIR, "mutator.db"));
  for (const parent of [ROOT, path.join(ROOT, "data"), path.join(ROOT, "runs")]) {
    let entries = [];
    try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch {}
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
        add(path.join(parent, e.name, "mutator.db"));
      }
    }
  }
  return [...found.values()];
}

// Runs marked 'running' in a store. Read-only open; returns [] on any failure (locked, no table, old
// node). NOTE: a crashed/killed loop leaves its run row 'running' forever — rows here are a claim,
// not proof of a live process; cross-check with loopProcesses().
export function runningRuns(dbPath) {
  let db = null;
  try {
    // Deferred import so a node without node:sqlite degrades gracefully instead of breaking every hook.
    const { DatabaseSync } = require_nodesqlite();
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
    return db
      .prepare(`SELECT id, suite, holdout, model, models, mutator_model, created_at FROM runs WHERE status = 'running'`)
      .all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

let _sqlite = null;
function require_nodesqlite() {
  if (!_sqlite) _sqlite = process.getBuiltinModule("node:sqlite");
  return _sqlite;
}

// The work lease the loop/test-run worker heartbeats every 5s while alive (scripts/db.js
// work_leases; name/TTL mirror WORK_LEASE_NAME/WORK_LEASE_TTL_MS there — keep in sync). A fresh
// lease means a worker is ADVANCING right now; its absence with 'running' rows means the loop is
// dead or wedged. This is THE liveness signal — process existence is not (orphaned/stalled loops
// linger for hours). Returns { owner, pid, run_id, kind, ageMs } or null (no lease / old schema).
export const WORK_LEASE_NAME = "worker";
export const WORK_LEASE_TTL_MS = 30000;
export function storeLease(dbPath) {
  let db = null;
  try {
    const { DatabaseSync } = require_nodesqlite();
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
    const row = db
      .prepare(`SELECT owner, pid, run_id, kind, heartbeat_at FROM work_leases WHERE name = ? AND heartbeat_at >= ?`)
      .get(WORK_LEASE_NAME, Date.now() - WORK_LEASE_TTL_MS);
    return row ? { ...row, ageMs: Date.now() - row.heartbeat_at } : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

// Newest run in a store, whatever its status — so an IDLE verdict can still say "there is a
// finished run here to resume" instead of reading as an empty store.
export function latestRun(dbPath) {
  let db = null;
  try {
    const { DatabaseSync } = require_nodesqlite();
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
    return db
      .prepare(`SELECT id, suite, status, rounds_target, created_at, ended_at FROM runs ORDER BY created_at DESC LIMIT 1`)
      .get() ?? null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

// GET a dashboard JSON endpoint with a short timeout. Resolves null when the server is down/slow.
export function apiGet(port, pathname, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

// node.exe processes whose command line mentions loop.js / run.mjs. SECONDARY evidence only: a
// process existing does not mean the loop is advancing (orphaned/wedged loops linger for hours) —
// the work lease (storeLease) is the liveness signal; this mostly supplies PIDs for cleanup and
// catches the sub-minute startup window before the lease/row is written. A bare `run.mjs --serve`
// is the DASHBOARD, not a loop — counting it made every session with an idle dashboard report
// "ACTIVE" (observed 2026-07-08); a process that both serves and runs a loop still matches via its
// --suite arg. Windows-only. Resolves NULL when the probe itself failed (PowerShell error/timeout —
// cold Get-CimInstance can exceed 5s), as distinct from [] = probe ran, no loop processes; node.exe
// always exists here (this hook is one), so empty stdout is also a failed probe.
export function loopProcesses(timeoutMs = 8000) {
  return new Promise((resolve) => {
    const ps = execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command",
       "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const rows = [];
        for (const line of stdout.split(/\r?\n/)) {
          const [pid, ...rest] = line.split("\t");
          const cmd = rest.join("\t");
          if (!cmd) continue;
          if (!/loop\.js|run\.mjs/i.test(cmd) || /\.claude[\\\/]hooks/i.test(cmd)) continue;
          if (/--serve\b/i.test(cmd) && !/--suite\b/i.test(cmd)) continue; // dashboard-only process
          rows.push({ pid: pid.trim(), cmd: cmd.trim() });
        }
        resolve(rows);
      }
    );
    ps.on("error", () => resolve(null));
  });
}

// The full picture: stores + their running rows and work leases, dashboard health/launches, loop
// processes (secondary), and the newest run per store when nothing is live.
export async function gatherStatus({ withProcesses = true } = {}) {
  const port = loadPort();
  const stores = discoverStores();
  const running = [];
  const leases = [];
  for (const s of stores) {
    for (const r of runningRuns(s)) running.push({ store: s, ...r });
    const l = storeLease(s);
    if (l) leases.push({ store: s, ...l });
  }

  const health = await apiGet(port, "/api/health");
  const dashboardUp = health?.service === "skill-mutator";
  const launches = dashboardUp ? (await apiGet(port, "/api/launches")) ?? [] : [];
  const runningLaunches = Array.isArray(launches) ? launches.filter((l) => l.status === "running") : [];

  const procs = withProcesses ? await loopProcesses() : null; // null = probe failed or skipped

  // Verdict. The work lease is authoritative: the worker heartbeats it every 5s, so a fresh lease
  // means a loop/test worker is ADVANCING right now. Process existence is NOT liveness (orphaned or
  // wedged loops linger for hours after a stall) — 'running' rows without a fresh lease are STALE
  // even if a loop-shaped process shows up; run-status prints the PID so it can be killed before
  // resuming. Processes/launches alone (no rows, no lease) still count as ACTIVE: that's the
  // sub-minute startup window before the lease and run row are written.
  let verdict = "IDLE";
  if (leases.length) verdict = "ACTIVE";
  else if (running.length) verdict = "STALE";
  else if ((procs?.length ?? 0) > 0 || runningLaunches.length > 0) verdict = "ACTIVE";

  // When no worker is live, surface each store's newest run: IDLE must never be read as "nothing
  // to resume" — a finished/stopped run resumes via the same launch command or /api/control add.
  const latest = [];
  if (verdict !== "ACTIVE") {
    for (const s of stores) {
      const r = latestRun(s);
      if (r) latest.push({ store: s, ...r });
    }
  }

  return { port, stores, running, leases, latest, dashboardUp, health, runningLaunches, procs, verdict };
}

export function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (d) => (data += d));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
    setTimeout(() => resolve(data), 3000).unref();
  });
}

export const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
