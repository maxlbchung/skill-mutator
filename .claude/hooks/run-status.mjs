// Is a mutation run happening RIGHT NOW? Prints a verdict + the evidence. Used two ways:
//   node .claude/hooks/run-status.mjs            manual check (run this BEFORE killing node PIDs,
//                                                restarting the dashboard, editing scripts/*.js
//                                                expecting live effect, or deleting data stores)
//   SessionStart hook (settings.json)            same output, injected as session context
//
// Verdicts (lease-based since 2026-07-18 — the work lease the worker heartbeats every 5s is the
// liveness signal; a process merely EXISTING is not liveness, orphaned/wedged loops linger for hours):
//   ACTIVE — a fresh work lease (or a just-starting loop process/launch): a worker is advancing.
//            Treat the DB as single-writer territory; a --real run is spending tokens.
//   STALE  — runs rows say 'running' but no fresh lease: the loop crashed, was killed, or wedged.
//            finishRun never settled the row. Re-running the SAME launch command resumes that run id
//            (already-complete cells are reused; unfinished cells re-run). If a loop-shaped process
//            still exists it is NOT advancing — kill it by the printed PID before resuming.
//   IDLE   — nothing running. NOT the same as "nothing to resume": the latest-run lines below say
//            whether a finished/stopped run exists in each store.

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

for (const l of status.leases) {
  L.push(`live worker lease: ${rel(l.store)} — pid ${l.pid ?? "?"}, kind ${l.kind ?? "?"}, run ${l.run_id ?? "(starting)"}, heartbeat ${Math.round(l.ageMs / 1000)}s ago`);
}
if (status.procs === null) {
  L.push("process probe FAILED (PowerShell listing errored/timed out) — verdict rests on lease + DB rows + dashboard; loop PIDs unavailable.");
} else if (status.procs.length) {
  L.push("loop-shaped processes:");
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
  L.push("=> 'running' rows with NO fresh work lease: the loop crashed, was killed, or is wedged — not advancing. Resume by re-running the same launch command (same run id => resumes; unfinished cells re-run).");
  if (status.procs?.length) {
    L.push("   A loop-shaped process still exists (PID above) but holds no lease — it is orphaned/wedged, not live. Kill it by PID before resuming; never taskkill /IM node.exe.");
  }
}

if (status.verdict !== "ACTIVE" && status.latest.length) {
  L.push("latest run per store (a finished/stopped run RESUMES via its original launch command or /api/control {action:'add'|'resume'}):");
  for (const r of status.latest) {
    L.push(`  ${rel(r.store)}: run ${r.id} suite=${r.suite} status=${r.status} rounds_target=${r.rounds_target ?? "-"} ended=${r.ended_at ?? "-"}`);
  }
}

console.log(L.join("\n"));
