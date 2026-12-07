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

import { spawn, spawnSync } from "node:child_process";
import { startWatchdog } from "./watchdog.js";

export const STDIO_DRAIN_MS = 2000;

const OMNIBOX_BIN = process.env.OMNIBOX_BIN || "omnibox";

// Fail FAST when omnigent can't actually run, instead of letting every spawn ENOENT at runtime. The
// loop records a failed mutate/build spawn as a REJECTED round (mutate.js: code !== 0 → not ok), so a
// misconfigured omnigent run silently no-ops EVERY round and still exits 0 / "complete" with the seed
// left as champion — a broken isolation config masquerading as a finished optimization (observed: 8
// rounds, all "mutate failed: spawn omnibox ENOENT"). Run once, at launcher construction (loop.js calls
// makeLauncher BEFORE db.startRun), so the failure aborts the run with a clear reason and writes no row.
function preflight() {
  // Omnibox's isolation is Linux-native and it wraps the build/grader/mutator COMMANDS — which here are
  // the host's (this Windows node.exe + drive-letter paths) and cannot execute inside a Linux box. So
  // omnigent requires the WHOLE app to run on Linux (WSL2 locally or a Linux/cloud host), NOT the
  // Windows orchestrator marshalling per-spawn — an approach design §7 explicitly rejects. When the app
  // genuinely runs inside WSL2, process.platform is "linux" and this branch is skipped.
  if (process.platform === "win32") {
    throw new Error(
      `sandbox "omnigent" can't run from the Windows host. Omnibox isolation is Linux-native and the ` +
        `build/grader/mutator commands it wraps are this host's (Windows node.exe + drive-letter paths), ` +
        `which can't execute inside a Linux box. Per design §7, run the ENTIRE app inside WSL2 — loop, DB, ` +
        `genomes, dashboard, and the '${OMNIBOX_BIN}' CLI all on the Linux side — and launch from there. ` +
        `On Windows itself, use sandbox "none".`
    );
  }
  // Linux/macOS (incl. inside WSL2): the CLI must be installed / on PATH (or OMNIBOX_BIN set). Probe by
  // resolvability only — any exit code means the binary EXISTS; only a spawn ENOENT means "not found".
  // A short timeout guards against a CLI that ignores --version (ETIMEDOUT ⇒ it ran ⇒ it's installed).
  const probe = spawnSync(OMNIBOX_BIN, ["--version"], { stdio: "ignore", timeout: 5000 });
  if (probe.error && probe.error.code === "ENOENT") {
    throw new Error(
      `sandbox "omnigent": the '${OMNIBOX_BIN}' CLI was not found on PATH. Every build/grader/mutator ` +
        `spawn is wrapped in '${OMNIBOX_BIN} run', so the run can't proceed. Install Omnigent/Omnibox ` +
        `(or set OMNIBOX_BIN to its absolute path). See design §7.`
    );
  }
}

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
  preflight(); // abort the run NOW with a clear reason, rather than ENOENT-ing every spawn later.
  const egress = opts.egress || [];
  return {
    mode: "omnigent",
    // timeoutMs is the INITIAL budget; heartbeatMs + heartbeatFile (mutate only) switch to a resettable
    // idle timeout once the watched log starts growing (see watchdog.js) — same semantics as none.js.
    run(cmd, args, { cwd, env, timeoutMs, heartbeatMs, heartbeatFile, stdio } = {}) {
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
        const wd = startWatchdog({
          timeoutMs,
          heartbeatMs,
          heartbeatFile,
          onExpire: () => { timedOut = true; try { child.kill("SIGTERM"); } catch {} },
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
          resolve({ code: 1, stdout: out, stderr: `${err}\n${e.message} (is the '${OMNIBOX_BIN}' CLI on PATH? omnigent mode needs Omnigent + WSL2 on Windows)`, timedOut });
        });
      });
    },
  };
}
