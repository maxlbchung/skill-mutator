// The "none" launcher (design §7): bare processes — today's behavior (separate cwd + process-tree
// kill on timeout). The default, and the standing mode for a single-researcher tool on skills/suites
// you authored and trust. Contamination is closed structurally by LAYOUT (the genome copy excludes
// eval/; the suite's answer files live outside any cell cwd), not by isolation. There is no guardrail
// beyond layout, so `--dangerously-skip-permissions` IS the danger — only run code you trust here.

import { spawn, spawnSync } from "node:child_process";
import { startWatchdog } from "./watchdog.js";

export const STDIO_DRAIN_MS = 2000;
import { guardPid } from "./jobguard.js";

function terminateTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
  else { try { process.kill(pid, "SIGTERM"); } catch {} }
}

// run(cmd, args, opts) → Promise<{ code, stdout, stderr, timedOut }>. The unified launcher contract
// (§7): same signature as omnibox.js. `stdio:'ignore'` is honored for spawns that write their own
// files (the supervisor); otherwise stdout/stderr are captured and returned.
export function createLauncher() {
  return {
    mode: "none",
    // timeoutMs is the INITIAL budget; heartbeatMs + heartbeatFile (mutate only) switch to a resettable
    // idle timeout once the watched log starts growing (see watchdog.js). Eval spawns pass neither, so
    // they keep the historical single-shot timeout.
    run(cmd, args, { cwd, env, timeoutMs, heartbeatMs, heartbeatFile, stdio } = {}) {
      return new Promise((resolve) => {
        const capture = stdio !== "ignore";
        const child = spawn(cmd, args, {
          cwd,
          env: env ? { ...process.env, ...env } : process.env,
          windowsHide: true,
          stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
        });
        // Structural leak containment (sandbox/jobguard.js): the child and every descendant it ever
        // creates — including a python orphaned when an agent's Bash timeout kills only its shell,
        // which terminateTree's /T walk can never reach — live in a kill-on-close Job Object with a
        // commit cap. No-op when the guard is unavailable; loop.js then runs the polling watchdog.
        guardPid(child.pid);
        let out = "";
        let err = "";
        let timedOut = false;
        const wd = startWatchdog({
          timeoutMs,
          heartbeatMs,
          heartbeatFile,
          onExpire: () => { timedOut = true; terminateTree(child.pid); },
        });
        if (capture) {
          child.stdout.on("data", (d) => (out += d));
          child.stderr.on("data", (d) => (err += d));
        }
        // 'exit' can fire before the stdout/stderr pipes are drained (Node docs; common on Windows),
        // which would truncate captured output (mutate.js parses the LAST stdout line). Resolve on
        // 'close' — but only wait STDIO_DRAIN_MS past exit, so an orphaned grandchild still holding
        // the pipe open can never wedge the caller.
        child.on("exit", (code) => {
          wd.stop();
          if (!capture) return resolve({ code: code ?? 1, stdout: out, stderr: err, timedOut });
          const t = setTimeout(() => resolve({ code: code ?? 1, stdout: out, stderr: err, timedOut }), STDIO_DRAIN_MS);
          child.once("close", () => { clearTimeout(t); resolve({ code: code ?? 1, stdout: out, stderr: err, timedOut }); });
        });
        child.on("error", (e) => {
          wd.stop();
          resolve({ code: 1, stdout: out, stderr: `${err}\n${e.message}`, timedOut });
        });
      });
    },
  };
}
