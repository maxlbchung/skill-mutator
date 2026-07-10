// sandbox/jobguard.js — REAL kernel behavior, not mocks: a guarded tree's orphan dies when the
// tree's root exits (KILL_ON_JOB_CLOSE), and a runaway allocator dies at the job's commit cap
// (JOB_MEMORY) with no polling involved. These are the two properties that make the 2026-07-08
// leak class (Bash-timeout-orphaned python growing 18.7 GB) structurally impossible.
// Skipped wholesale when the guard is unavailable (non-Windows / no csc) — the callers then run
// the reap.js polling watchdog instead, which has its own tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { jobGuardExe, guardPid } from "../scripts/sandbox/jobguard.js";

const exe = jobGuardExe({ log: () => {} });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid) => { try { spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" }); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitExit = (child, ms) => new Promise((resolve) => {
  if (child.exitCode != null) return resolve(child.exitCode); // already exited — 'exit' won't re-fire
  const t = setTimeout(() => resolve("timeout"), ms);
  child.on("exit", (code) => { clearTimeout(t); resolve(code); });
});
async function until(pred, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(step); }
  return pred();
}

test("guard exe compiles once and is cached by source hash", { skip: !exe && "jobguard unavailable on this host" }, () => {
  assert.ok(fs.existsSync(exe), "compiled exe exists");
  assert.equal(jobGuardExe({ log: () => {} }), exe, "second resolve reuses the cache");
});

test("KILL_ON_JOB_CLOSE: an orphaned grandchild dies when the guarded root exits", { skip: !exe && "jobguard unavailable on this host" }, async (t) => {
  // The root waits (so guard assignment is settled), THEN spawns a detached long-lived grandchild
  // — the exact leak shape: kill only the root and, without a job, the grandchild survives.
  const rootScript = `
    setTimeout(() => {
      const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 600000)"], { detached: true, stdio: "ignore" });
      c.unref();
      console.log("GRANDCHILD:" + c.pid);
      setTimeout(() => {}, 600000); // park
    }, 1500);
  `;
  const root = spawn(process.execPath, ["-e", rootScript], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let grandchild = null;
  root.stdout.on("data", (d) => { const m = String(d).match(/GRANDCHILD:(\d+)/); if (m) grandchild = Number(m[1]); });
  t.after(() => { if (root.pid) kill(root.pid); if (grandchild) kill(grandchild); });

  const guard = guardPid(root.pid, { maxMB: 0, log: () => {} }); // containment only, no cap
  assert.ok(guard, "guard spawned");
  assert.ok(await until(() => grandchild != null, 10000), "grandchild reported");
  assert.ok(alive(grandchild), "grandchild is running before the root dies");

  process.kill(root.pid); // single-process kill — exactly how orphans are made
  assert.ok(await until(() => !alive(grandchild), 10000), "orphaned grandchild was killed by the job (kill-on-close)");
  assert.equal(await waitExit(guard, 10000), 0, "guard exited cleanly after its target");
});

test("JOB_MEMORY cap: a runaway allocator dies at the cap with no polling", { skip: !exe && "jobguard unavailable on this host" }, async (t) => {
  // Waits past assignment, then allocates 64 MB every 25 ms — unguarded this reaches ~2 GB;
  // under a 256 MB job cap the allocations start failing almost immediately and the process dies.
  const runawayScript = `
    setTimeout(() => {
      const a = [];
      setInterval(() => { for (let i = 0; i < 2; i++) a.push(Buffer.alloc(64 * 1024 * 1024, 1)); }, 25);
    }, 1500);
    setTimeout(() => {}, 600000);
  `;
  const runaway = spawn(process.execPath, ["-e", runawayScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { if (runaway.pid) kill(runaway.pid); });

  const guard = guardPid(runaway.pid, { maxMB: 256, log: () => {} });
  assert.ok(guard, "guard spawned");
  const code = await waitExit(runaway, 30000);
  assert.notEqual(code, "timeout", "the runaway was stopped by the kernel cap");
  assert.notEqual(code, 0, "…and it died of allocation failure, not a clean exit");
});
