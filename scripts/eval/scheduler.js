// ─── SURGICAL EXTRACT from skill-eval ───────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/builds.js @ f5fa677 (2026-06-15). Provenance: SURGICAL EXTRACT — the
// per-cell build mechanics (.failed-skip + supervisor spawn + parseStreamMetrics) and the
// concurrency pump, carved out of builds.js. The DB write (`db.writeBuildMetrics`) is DROPPED: the
// orchestrator (evaluate.js) settles cells via its `onCell` hook instead. The supervisor spawn is
// routed through the launcher (design §7). Diverges from upstream BY CONSTRUCTION (no DB) — diff by
// hand on re-sync.
// ────────────────────────────────────────────────────────────────────────────────────────────────

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStreamMetrics } from "./stream-metrics.js";

const SUPERVISOR_PATH = fileURLToPath(new URL("./supervisor.js", import.meta.url));

// Build ONE cell: skip (paid build) if a provision marker already failed it; else spawn the
// supervisor THROUGH the launcher, then parse stream.jsonl once. Returns { status, metrics } with
// status ∈ {'built','failed'} ('built' = build OK, grade still owed). No DB.
export async function buildCell({ cellDir, promptFile, model, maxTurns, launcher }) {
  // A cell whose provision failed at layout already carries a .failed marker — skip the (paid) build.
  if (fs.existsSync(path.join(cellDir, ".failed"))) {
    return { status: "failed", metrics: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, steps: 0 } };
  }

  await launcher.run(
    process.execPath,
    [SUPERVISOR_PATH, "--cell-dir", cellDir, "--prompt-file", promptFile, "--model", model, "--max-turns", String(maxTurns)],
    { stdio: "ignore" } // the supervisor writes its own files (stream.jsonl, stderr.log); no captured output
  );

  const metrics = await parseStreamMetrics(path.join(cellDir, "stream.jsonl"));
  const failed = fs.existsSync(path.join(cellDir, ".failed")) || metrics.failed || !metrics.resultSeen;
  return { status: failed ? "failed" : "built", metrics };
}

// The concurrency pump, lifted from runBuilds: run `worker(item, index)` over every item, at most
// `limit` in flight, resolving when all settle. A worker that throws settles that item to a
// `{ error }` result (the orchestrator decides what that means) and never wedges the pool.
export function runPool(items, limit, worker) {
  const max = Math.max(1, limit);
  const results = new Array(items.length);
  let next = 0;
  let active = 0;
  return new Promise((resolve) => {
    const pump = () => {
      if (next >= items.length && active === 0) {
        resolve(results);
        return;
      }
      while (active < max && next < items.length) {
        const i = next++;
        active++;
        Promise.resolve(worker(items[i], i))
          .then((r) => (results[i] = r))
          .catch((err) => (results[i] = { error: String(err) }))
          .finally(() => {
            active--;
            pump();
          });
      }
    };
    pump();
  });
}
