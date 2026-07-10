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

export function loadPort() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf-8")).port ?? 5210;
  } catch {
    return 5210;
  }
}

// Mirror server.js discoverStores(): data/, the root, runs/*, any direct child dir with a mutator.db,
// plus SKILL_EVAL_DATA_DIR. A store is any mutator.db file.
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
  if (process.env.SKILL_EVAL_DATA_DIR) add(path.join(process.env.SKILL_EVAL_DATA_DIR, "mutator.db"));
  for (const parent of [ROOT, path.join(ROOT, "runs")]) {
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

// node.exe processes whose command line mentions loop.js / run.mjs — the actual "is a loop alive"
// signal. A bare `run.mjs --serve` is the DASHBOARD, not a loop — counting it made every session
// with an idle dashboard report "ACTIVE / a run is IN PROGRESS" (observed 2026-07-08); a process
// that both serves and runs a loop still matches via its --suite arg. Windows-only (this is a
// Windows-only project); best-effort with a hard cap.
export function loopProcesses(timeoutMs = 5000) {
  return new Promise((resolve) => {
    const ps = execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command",
       "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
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
    ps.on("error", () => resolve([]));
  });
}

// The full picture: stores + their running rows, dashboard health/launches, live loop processes.
export async function gatherStatus({ withProcesses = true } = {}) {
  const port = loadPort();
  const stores = discoverStores();
  const running = [];
  for (const s of stores) for (const r of runningRuns(s)) running.push({ store: s, ...r });

  const health = await apiGet(port, "/api/health");
  const dashboardUp = health?.service === "skill-mutator";
  const launches = dashboardUp ? (await apiGet(port, "/api/launches")) ?? [] : [];
  const runningLaunches = Array.isArray(launches) ? launches.filter((l) => l.status === "running") : [];

  const procs = withProcesses ? await loopProcesses() : null;

  // Verdict: ACTIVE (a loop is really alive), STALE (rows claim running but no process — crashed or
  // killed loop; resume continues it), or IDLE.
  let verdict = "IDLE";
  const alive = (procs?.length ?? 0) > 0 || runningLaunches.length > 0;
  if (running.length && alive) verdict = "ACTIVE";
  else if (running.length) verdict = withProcesses ? "STALE" : "MAYBE";
  else if (alive) verdict = "ACTIVE"; // process up, row not yet written (round 0 setup) — treat as live

  return { port, stores, running, dashboardUp, health, runningLaunches, procs, verdict };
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
