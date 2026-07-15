// ─── COPIED VERBATIM from skill-eval ────────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/suite.js @ f5fa677 (2026-06-15). Provenance: VERBATIM (re-sync
// wholesale; imports only ./prompts.js). Do NOT edit by hand — diff against upstream on re-sync.
// ────────────────────────────────────────────────────────────────────────────────────────────────
//
// Suite loader (design v3 §4). A run evaluates one skill against a TASK SUITE — N tasks, each with its
// own build prompt and (optionally) its own input fixtures, graded by one shared runner. A suite is a
// strict superset of the v2 contract: an eval/ dir with NO suite.md is treated as a one-task suite
// with id 'default', so every existing skill runs unchanged.
//
//   eval/
//   ├── suite.md            # frontmatter: name, split, runner, provision (optional); body = prose
//   ├── tasks.jsonl         # one row per task: { id, prompt, inputs?, required?, elements? }
//   ├── run-eval            # the shared grader (suite-level)
//   └── fixtures/<task-id>/ # OPTIONAL per-task static input files

import fs from "node:fs";
import path from "node:path";
import { splitFrontmatter, findEvalDoc, parseEvalMd, parseFrontmatterFields } from "./prompts.js";

// Locate suite.md case-insensitively (suite.md / SUITE.md), like findEvalDoc.
export function suiteManifestPath(evalDir) {
  if (!fs.existsSync(evalDir)) return null;
  const match = fs.readdirSync(evalDir).find((f) => /^suite\.md$/i.test(f));
  return match ? path.join(evalDir, match) : null;
}

export function isSuite(evalDir) {
  return suiteManifestPath(evalDir) != null;
}

// Task ids name on-disk dirs (prompts/<id>/, fixtures/<id>/) and are right-split out of the cell dir
// name, so they must be path-safe and "__"-free (the cell-dir segment separator).
function validateTaskId(id, where, seen) {
  if (typeof id !== "string" || !id.trim()) throw new Error(`${where}: task is missing a non-empty "id"`);
  const t = id.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(t) || t.includes("__")) {
    throw new Error(`${where}: task id "${t}" must match [A-Za-z0-9._-]+ and contain no "__"`);
  }
  if (seen.has(t)) throw new Error(`${where}: duplicate task id "${t}"`);
  seen.add(t);
  return t;
}

// Normalize a tasks.jsonl row to the same shape parseEvalMd produces for a v2 doc.
function normalizeTask(raw, where) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: each task must be a JSON object`);
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) throw new Error(`${where} (id ${raw.id ?? "?"}): missing a non-empty "prompt"`);
  const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  return { id: String(raw.id).trim(), prompt, inputs: arr(raw.inputs), required: arr(raw.required), elements: arr(raw.elements) };
}

// Load the suite at evalDir. Returns:
//   { suiteId, split, runner, provision, legacy, tasks:[{id,prompt,inputs,required,elements}] }
// `legacy` is true for the one-task 'default' fallback (no suite.md) — used to keep the v2 runner
// arg convention. `promptOverride` is only meaningful for a single task; multi-task → throws.
// `maxTasks` caps T (logged when it truncates — silent truncation reads as full coverage).
export function loadSuite(evalDir, { promptOverride = null, maxTasks = null } = {}) {
  const manifest = suiteManifestPath(evalDir);

  if (!manifest) {
    // Legacy one-task suite: the v2 eval.md IS the single task 'default'.
    const evalMd = findEvalDoc(evalDir);
    if (!evalMd) throw new Error(`no suite.md or eval.md (the test contract) in ${evalDir}`);
    const spec = parseEvalMd(evalMd);
    return {
      suiteId: null,
      split: null,
      runner: spec.runner,
      provision: null,
      legacy: true,
      tasks: [{ id: "default", prompt: spec.prompt, inputs: spec.inputs, required: spec.required, elements: spec.elements }],
    };
  }

  const { fm } = splitFrontmatter(fs.readFileSync(manifest, "utf-8"));
  const meta = parseFrontmatterFields(fm);

  const runner = meta.runner;
  if (!Array.isArray(runner) || runner.length === 0 || runner.some((x) => typeof x !== "string")) {
    throw new Error(`suite.md frontmatter must set runner to a non-empty string array, e.g. runner: ["python","run-eval.py"]`);
  }
  const provision = meta.provision ?? null;
  if (provision != null && (!Array.isArray(provision) || provision.length === 0 || provision.some((x) => typeof x !== "string"))) {
    throw new Error(`suite.md "provision" must be a non-empty string array (or omitted), e.g. provision: ["python","provision.py"]`);
  }
  const split = meta.split ?? null;
  // LOCAL DIVERGENCE from upstream skill-eval (which allows train/test/dev): this project's
  // vocabulary is train/val/test. Keep "val" here when re-syncing suite.js from upstream.
  if (split != null && !["train", "test", "val"].includes(split)) {
    throw new Error(`suite.md "split" must be one of "train", "test", "val"`);
  }
  const suiteId = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : null;

  const tasksPath = path.join(evalDir, "tasks.jsonl");
  if (!fs.existsSync(tasksPath)) throw new Error(`suite.md present but tasks.jsonl is missing in ${evalDir}`);
  const lines = fs.readFileSync(tasksPath, "utf-8").split(/\r?\n/);
  const seen = new Set();
  let tasks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const where = `tasks.jsonl line ${i + 1}`;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch (e) {
      throw new Error(`${where}: invalid JSON: ${e.message}`);
    }
    const t = normalizeTask(raw, where);
    t.id = validateTaskId(t.id, where, seen);
    tasks.push(t);
  }
  if (!tasks.length) throw new Error(`tasks.jsonl has no tasks in ${evalDir}`);

  if (promptOverride != null && tasks.length > 1) {
    throw new Error(`--prompt/--prompt-file is not supported for a multi-task suite (${tasks.length} tasks) — it would apply ambiguously to all of them`);
  }
  if (maxTasks != null && tasks.length > maxTasks) {
    console.warn(
      `⚠ suite has ${tasks.length} tasks; capping to maxTasksPerSession=${maxTasks} ` +
        `(dropping ${tasks.length - maxTasks} — this is a TRUNCATED slice, not full coverage)`
    );
    tasks = tasks.slice(0, maxTasks);
  }

  return { suiteId, split, runner, provision, legacy: false, tasks };
}
