// Sandbox selector (design §7, Part D). Two modes, one config switch — NO trust detection. Returns
// the launcher matching `config.sandbox`, which the evaluator (build + grader spawns) and the mutate
// step spawn through. The launcher contract is `run(cmd, args, { cwd, env, timeoutMs, heartbeatMs, heartbeatFile, stdio }) →
// Promise<{ code, stdout, stderr, timedOut }>`, identical across modes, so no loop/evaluate logic
// changes with the mode — only what "run this command" means.

import { createLauncher as createNone } from "./none.js";
import { createLauncher as createOmnibox } from "./omnibox.js";

// cfg: the mutator config. cfg.sandbox ∈ {"none","omnigent"}; cfg.omnigent.egress is the allow-list.
export function makeLauncher(cfg = {}) {
  const mode = cfg.sandbox || "none";
  if (mode === "none") return createNone();
  if (mode === "omnigent") return createOmnibox({ egress: cfg.omnigent?.egress || [] });
  throw new Error(`unknown sandbox mode "${mode}" (expected "none" or "omnigent")`);
}
