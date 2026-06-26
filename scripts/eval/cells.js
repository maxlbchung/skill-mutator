// ─── CLEAN EXTRACT from skill-eval ──────────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/config.js @ f5fa677 (2026-06-15). Provenance: CLEAN EXTRACT — these
// are the self-contained, db/regime-free cell-enumeration helpers lifted out of config.js (the
// config-loading + matrix-override + suites-validation surface stays behind in skill-eval). On
// re-sync, diff these functions against config.js by hand.
// ────────────────────────────────────────────────────────────────────────────────────────────────

import path from "node:path";

// Replicate indices are zero-padded so cell directories sort in run order.
// Width is at least 2 (00, 01, …) and grows for large N.
export function replicateWidth(replicates) {
  return Math.max(2, String(Math.max(0, replicates - 1)).length);
}

// Cell dir name: <model>__<condition>__<task>__<replicate>. Task ids are validated "__"-free at suite
// load, so parseCellDir can right-split unambiguously. A legacy/one-task suite uses task 'default'.
// (The Windows MAX_PATH fix lives in the work-dir layout — evaluate.js truncates the 64-char genome
// hash in the eval dir name — NOT here, so this stays byte-faithful to upstream cellDirName.)
export function cellDirName({ model, condition, task = "default", replicate }, width) {
  return `${model}__${condition}__${task}__${String(replicate).padStart(width, "0")}`;
}

// The full M×C×T×N cell list in deterministic (config) order: model → condition → task → replicate.
// `cfg.matrix` carries { models, conditions, replicates }. `tasks` is the suite's task-id list
// (defaults to the one-task 'default' suite).
export function cells(cfg, tasks = ["default"]) {
  const width = replicateWidth(cfg.matrix.replicates);
  const out = [];
  for (const model of cfg.matrix.models) {
    for (const condition of cfg.matrix.conditions) {
      for (const task of tasks) {
        for (let replicate = 0; replicate < cfg.matrix.replicates; replicate++) {
          out.push({ model, condition, task, replicate, dir: cellDirName({ model, condition, task, replicate }, width) });
        }
      }
    }
  }
  return out;
}

// Generated/scratch files that must never affect a snapshot hash or land in an eval/ snapshot.
export const EVAL_EXCLUDE = new Set(["__pycache__", ".DS_Store", "Thumbs.db"]);
const EVAL_EXCLUDE_EXT = new Set([".pyc", ".pyo"]);

// True if a relative path (given as its path segments) is a generated/scratch artifact. `extraNames`
// adds the runner's declared output names so a leftover grader output can't perturb a hash.
export function isEvalExcluded(relParts, extraNames = null) {
  if (relParts.some((p) => EVAL_EXCLUDE.has(p))) return true;
  const base = relParts[relParts.length - 1];
  if (EVAL_EXCLUDE_EXT.has(path.extname(base).toLowerCase())) return true;
  if (extraNames && extraNames.has(base)) return true;
  return false;
}
