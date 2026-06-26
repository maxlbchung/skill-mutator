// The "none" launcher (design §7): bare processes — today's behavior (separate cwd + process-tree
// kill on timeout). The default, and the standing mode for a single-researcher tool on skills/suites
// you authored and trust. Contamination is closed structurally by LAYOUT (the genome copy excludes
// eval/; the suite's answer files live outside any cell cwd), not by isolation. There is no guardrail
// beyond layout, so `--dangerously-skip-permissions` IS the danger — only run code you trust here.

import { spawn, spawnSync } from "node:child_process";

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
    run(cmd, args, { cwd, env, timeoutMs, stdio } = {}) {
      return new Promise((resolve) => {
        const capture = stdio !== "ignore";
        const child = spawn(cmd, args, {
          cwd,
          env: env ? { ...process.env, ...env } : process.env,
          windowsHide: true,
          stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
        });
        let out = "";
        let err = "";
        let timedOut = false;
        let timer = null;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            terminateTree(child.pid);
          }, timeoutMs);
        }
        if (capture) {
          child.stdout.on("data", (d) => (out += d));
          child.stderr.on("data", (d) => (err += d));
        }
        child.on("exit", (code) => {
          if (timer) clearTimeout(timer);
          resolve({ code: code ?? 1, stdout: out, stderr: err, timedOut });
        });
        child.on("error", (e) => {
          if (timer) clearTimeout(timer);
          resolve({ code: 1, stdout: out, stderr: `${err}\n${e.message}`, timedOut });
        });
      });
    },
  };
}
