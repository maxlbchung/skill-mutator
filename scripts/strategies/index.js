// The strategy registry (design v4 §3). loop.js resolves --strategy against STRATEGIES[id] and
// hands the module to the round driver. All built-ins share the {id, label, description,
// needsRefs, planRound(ctx), integrateRound(ctx, results)} shape. A candidate's `refHashes` is an
// ARRAY of additional merge parents (empty for plain mutates) — population's crossover children
// emit one, and a future N-parent merge strategy can emit as many as it wants; mutate.js passes
// each as a --ref dir.

import greedy from "./greedy.js";
import branching from "./branching.js";
import population from "./population.js";

export const STRATEGIES = { greedy, branching, population };
export const DEFAULT_STRATEGY = "greedy";

export function getStrategy(id) {
  return STRATEGIES[id ?? DEFAULT_STRATEGY] ?? null;
}

export function validateStrategyOptions(id, opts) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) return { ok: false, error: "strategy options must be a JSON object" };
  const intAtLeastOne = (key) => opts[key] == null || (Number.isInteger(Number(opts[key])) && Number(opts[key]) >= 1);
  if (id === "branching" && !intAtLeastOne("width")) return { ok: false, error: "branching width must be an integer >= 1" };
  if (id === "population") {
    if (!intAtLeastOne("pool")) return { ok: false, error: "population pool must be an integer >= 1" };
    if (!intAtLeastOne("children")) return { ok: false, error: "population children must be an integer >= 1" };
    if (opts.crossoverRate != null && !(Number.isFinite(Number(opts.crossoverRate)) && Number(opts.crossoverRate) >= 0 && Number(opts.crossoverRate) <= 1)) {
      return { ok: false, error: "population crossoverRate must be in [0, 1]" };
    }
  }
  return { ok: true };
}
