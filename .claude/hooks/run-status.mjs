// Is a mutation run happening RIGHT NOW? Prints a verdict + the evidence. Used two ways:
//   node .claude/hooks/run-status.mjs            manual check (run this BEFORE killing node PIDs,
//                                                restarting the dashboard, editing scripts/*.js
//                                                expecting live effect, or deleting data stores)
//   SessionStart hook (settings.json)            same output, injected as session context
//
// Verdicts:
//   ACTIVE — a loop process (or dashboard-spawned launch) is alive; treat the DB as single-writer
//            territory and don't kill node blindly (a --real run is spending tokens).
//   STALE  — runs rows say 'running' but no loop process exists: the loop crashed or was killed.
//            finishRun never settled the row. Re-running the SAME launch command resumes that run id
//            (already-complete cells are reused; unfinished cells re-run).
//   IDLE   — nothing running.

import { gatherStatus, rel } from "./lib.mjs";

const status = await gatherStatus({ withProcesses: true });
const L = [];

L.push(`[skill-mutator run status] verdict: ${status.verdict}`);

if (status.dashboardUp) {
  const stale = status.health?.stale ? " — RUNNING STALE CODE (scripts/*.js changed since it started; restart before trusting server behavior)" : "";
  L.push(`dashboard: UP on http://localhost:${status.port} (store: ${status.health?.store ?? "?"})${stale}`);
} else {
  L.push(`dashboard: down (port ${status.port})`);
}

if (status.procs?.length) {
  L.push("live loop processes:");
  for (const p of status.procs) L.push(`  PID ${p.pid}: ${p.cmd.slice(0, 160)}`);
}
for (const l of status.runningLaunches) {
  L.push(`dashboard-spawned launch ${l.id} (pid ${l.pid}, ${l.real ? "REAL — spending tokens" : "dry"}): ${l.cmd?.slice(0, 140)}`);
}

if (status.running.length) {
  L.push("runs marked 'running' in the DB:");
  for (const r of status.running) {
    L.push(`  ${rel(r.store)}: run ${r.id} suite=${r.suite} models=${r.models ?? r.model} (started ${r.created_at})`);
  }
}

if (status.verdict === "ACTIVE") {
  L.push("=> A run is IN PROGRESS. Do not: kill node processes blindly, restart/stop the dashboard, delete data stores, or expect scripts/*.js edits to affect the live loop (code was loaded at startup). Stop it cleanly at a round boundary via POST /api/control {action:'stop', runId} on the dashboard.");
} else if (status.verdict === "STALE") {
  L.push("=> 'running' rows with no live process: a loop crashed or was killed mid-run. Not actually running. Resume by re-running the same launch command (same run id => resumes; unfinished cells re-run).");
}

console.log(L.join("\n"));
