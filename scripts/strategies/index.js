// The strategy registry (design v4 §3). loop.js resolves --strategy against STRATEGIES[id] and
// hands the module to the round driver. All four built-ins share the {id, label, description,
// needsRefs, planRound(ctx), integrateRound(ctx, results)} shape. A candidate's `refHashes` is an
// ARRAY of additional merge parents (empty for plain mutates) — crossover emits one, and a future
// N-parent merge strategy can emit as many as it wants; mutate.js passes each as a --ref dir.

import greedy from "./greedy.js";
import branching from "./branching.js";
import crossover from "./crossover.js";
import population from "./population.js";

export const STRATEGIES = { greedy, branching, crossover, population };
export const DEFAULT_STRATEGY = "greedy";

export function getStrategy(id) {
  return STRATEGIES[id ?? DEFAULT_STRATEGY] ?? null;
}
