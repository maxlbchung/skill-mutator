// The "omnigent" launcher (design §7): every agent spawn (build, grader, mutator) wrapped in
// Omnigent's Omnibox for STRUCTURAL isolation (FS confinement via bubblewrap+seccomp, a credential
// proxy that lets the agent USE but never READ the API key, default-deny egress). All the hard
// isolation work lives inside Omnigent — this launcher is just a CLI shell-out (the same shape as
// none.js), which is exactly why Omnigent is the hardened mode: tens of lines, not a Win32 addon.
//
// Reach for this only when you need structural isolation — untrusted benchmark code you didn't write,
// or a publishable "the optimizer provably never touched the test data" guarantee. Omnibox's isolation
// is Linux-native, so on Windows the whole app runs inside WSL2 (design §7); this launcher assumes the
// `omnibox` CLI is on PATH (in WSL2, or on a Linux/macOS host, or pointing at a cloud host).
//
// NOTE: this mode requires Omnigent + (on Windows) WSL2 to be installed and is NOT exercised by the
// zero-spend dry run. It is wired through the same `run()` contract as none.js so the evaluator,
// runner, and mutate are byte-identical regardless of mode — only what "run this command" means
// changes (design §7). The egress allow-list comes from config.omnigent.egress.

import { spawn } from "node:child_process";

const OMNIBOX_BIN = process.env.OMNIBOX_BIN || "omnibox";

// Build the `omnibox run` argv: bind-mount the cell cwd, allow the configured egress hosts, then the
// command. The agent runs inside the box with the cwd bind-mounted and results read back from files
// (the cwd is shared, so result.json / stream.jsonl land where the orchestrator already reads them).
function omniboxArgs({ cwd, egress, cmd, args }) {
  const a = ["run"];
  if (cwd) a.push("--bind", cwd);
  for (const host of egress || []) a.push("--allow-net", host);
  a.push("--", cmd, ...args);
  return a;
}

export function createLauncher(opts = {}) {
  const egress = opts.egress || [];
  return {
    mode: "omnigent",
    run(cmd, args, { cwd, env, timeoutMs, stdio } = {}) {
      return new Promise((resolve) => {
        const capture = stdio !== "ignore";
        const child = spawn(OMNIBOX_BIN, omniboxArgs({ cwd, egress, cmd, args }), {
          // cwd intentionally NOT set on the host process — omnibox binds it inside the box.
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
            try { child.kill("SIGTERM"); } catch {}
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
          resolve({ code: 1, stdout: out, stderr: `${err}\n${e.message} (is the '${OMNIBOX_BIN}' CLI on PATH? omnigent mode needs Omnigent + WSL2 on Windows)`, timedOut });
        });
      });
    },
  };
}
