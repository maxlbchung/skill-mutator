// Sandbox selector (design §7, Part D). Two modes, one config switch — NO trust detection. Returns
// the launcher matching `config.sandbox`, which the evaluator (build + grader spawns) and the mutate
// step spawn through. The launcher contract is `run(cmd, args, { cwd, binds, env, timeoutMs, heartbeatMs, heartbeatFile, stdio }) →
// Promise<{ code, stdout, stderr, timedOut, spawnError? }>`, identical across modes, so no loop/evaluate logic
// changes with the mode — only what "run this command" means.

import { createLauncher as createNone } from "./none.js";
import { createLauncher as createOmnibox } from "./omnibox.js";
import path from "node:path";

// cfg: the mutator config. cfg.sandbox ∈ {"none","omnigent"}; cfg.omnigent.egress is the allow-list.
export function makeLauncher(cfg = {}) {
  const mode = cfg.sandbox || "none";
  const base = mode === "none"
    ? createNone()
    : mode === "omnigent"
      ? createOmnibox({ egress: cfg.omnigent?.egress || [] })
      : null;
  if (!base) throw new Error(`unknown sandbox mode "${mode}" (expected "none" or "omnigent")`);

  // supervisor.js owns build artifacts but has no wall-clock timer. Inject a progress-aware
  // watchdog here so the synced evaluator fork stays untouched: initial silence gets the full
  // build timeout, then each stream.jsonl write resets the shorter idle timeout.
  return {
    ...base,
    run(cmd, args, opts = {}) {
      const isSupervisor = args?.some((a) => /(?:^|[\\/])supervisor\.js$/i.test(String(a)));
      if (!isSupervisor || opts.timeoutMs != null) return base.run(cmd, args, opts);
      const i = args.indexOf("--cell-dir");
      const cellDir = i >= 0 ? args[i + 1] : null;
      return base.run(cmd, args, {
        ...opts,
        timeoutMs: cfg.buildTimeoutMs,
        heartbeatMs: cfg.buildHeartbeatMs,
        heartbeatFile: cellDir ? path.join(cellDir, "stream.jsonl") : undefined,
      });
    },
  };
}
