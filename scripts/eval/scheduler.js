// ─── SURGICAL EXTRACT from skill-eval ───────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/builds.js @ f5fa677 (2026-06-15). Provenance: SURGICAL EXTRACT — the
// per-cell build mechanics (supervisor spawn + parseStreamMetrics + how the build ended) and the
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

// How a build ended, as `<kind>` or `<kind>: <detail>` (cells.outcome). The split decides what the cell
// is worth. The agent's own doing — out of turns, a tool call that hung — is a RESULT: whatever is on
// disk gets graded. Dropping those cells instead rewarded a skill for making hard tasks hang (0.80 → 0.89
// in the repro). Everything the agent didn't cause is `infra-*`: no score, retried.
//   ok · max-turns · tool-hang · context-overflow
//   infra-api · infra-spawn · infra-silent · infra-crash · infra-provision · infra-agent-changed
//   infra-grader (it said so: exit 3) · infra-grader-unclear (evaluate.js: it fails on this task's every cell)
//   grader-crash (evaluate.js: the grader choked on this deliverable — scored 0)
export const isInfra = (outcome) => /^infra-/.test(outcome ?? "");
// Signals that say the environment is down whatever the genome. An unexplained crash, of the agent or the
// grader, is not one: it could be this candidate's doing, and stopping the run for it would stop every
// resume at the same place.
export const isOutage = (outcome) => isInfra(outcome) && !/^infra-(?:crash|grader-unclear)/.test(outcome);

export function classifyBuild({ metrics, timedOut = false, spawnError = null, marker = null, stderr = "" }) {
  const { stop, resultSeen, failed, pendingTool } = metrics;
  const text = stop?.text ?? "";
  const brief = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (stop?.subtype === "error_max_turns" || stop?.reason === "max_turns") return "max-turns";
  if (resultSeen && !failed && marker == null) return "ok";
  if (/prompt is too long|prompt_too_long|context (?:window|length)/i.test(`${stop?.reason} ${text}`)) return "context-overflow";
  if (stop && (stop.reason === "api_error" || stop.apiStatus != null || /API Error|usage limit|rate limit|authenticat|credit balance/i.test(text))) {
    return `infra-api: ${brief(text) || stop.apiStatus}`;
  }
  const spawnFailure = spawnError ?? /\bspawn .*?\bE[A-Z]{3,}/.exec(stderr)?.[0];
  if (spawnFailure) return `infra-spawn: ${brief(spawnFailure)}`;
  if (!resultSeen && timedOut) return pendingTool ? `tool-hang: ${pendingTool}` : "infra-silent: no output until the watchdog fired";
  return `infra-crash: exit ${marker ?? "?"} ${brief(text || stderr)}`.trim();
}

// Build ONE cell: spawn the supervisor THROUGH the launcher, then parse stream.jsonl once. The agent works
// in `cwd`; everything the harness writes goes to `cellDir`. Returns { outcome, metrics }. No DB.
export async function buildCell({ cellDir, cwd = cellDir, promptFile, model, maxTurns, launcher }) {
  const { timedOut, spawnError } = await launcher.run(
    process.execPath,
    [SUPERVISOR_PATH, "--cell-dir", cellDir, "--cwd", cwd, "--prompt-file", promptFile, "--model", model, "--max-turns", String(maxTurns)],
    { stdio: "ignore", binds: [cwd, cellDir, path.dirname(promptFile)] } // it writes its own files; no captured output
  );

  const read = (name) => { try { return fs.readFileSync(path.join(cellDir, name), "utf-8"); } catch { return null; } };
  const metrics = await parseStreamMetrics(path.join(cellDir, "stream.jsonl"));
  return { outcome: classifyBuild({ metrics, timedOut, spawnError, marker: read(".failed"), stderr: read("stderr.log")?.slice(0, 1000) }), metrics };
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
