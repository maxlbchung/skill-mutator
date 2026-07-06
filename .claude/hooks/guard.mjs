// PreToolUse guard for Bash/PowerShell commands. Three protections, all learned the hard way:
//   1. DENY blanket node.exe kills (taskkill /IM node, Stop-Process -Name node, pkill node): Claude
//      Code itself runs on node, and so does any live mutation run — kill by PID from the port instead
//      (netstat -ano | findstr :5210).
//   2. ASK before a --real run launch: real runs spend tokens (#tasks × replicates × models per
//      candidate, every round, plus one mutator call per round).
//   3. ASK/DENY before deleting data stores (mutator.db / genomes / evals / data dirs, git clean -x):
//      DENY while a run is actively writing them, ASK otherwise.
// Anything else: exit silently (no opinion). This hook must never crash a tool call — every path is
// wrapped, and unknown input allows by default.

import { readStdin, discoverStores, runningRuns, loopProcesses } from "./lib.mjs";

const decide = (decision, reason) => {
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  }));
  process.exit(0);
};

try {
  const input = JSON.parse((await readStdin()) || "{}");
  const cmd = String(input?.tool_input?.command ?? "");
  if (!cmd) process.exit(0);

  // 1. Blanket node kills — always deny, run or no run.
  const KILL_ALL_NODE =
    /taskkill\b[^\n]*\/im\s+"?node(\.exe)?"?/i.test(cmd) ||
    /stop-process\b[^\n|]*-name\s+["']?node["']?/i.test(cmd) ||
    /get-process\b[^|\n]*\bnode\b[^\n]*\|[^\n]*stop-process/i.test(cmd) ||
    /\b(pkill|killall)\b[^\n]*\bnode\b/i.test(cmd);
  if (KILL_ALL_NODE) {
    decide("deny",
      "This kills EVERY node.exe — including Claude Code itself and any live mutation run. " +
      "Kill by PID instead: `netstat -ano | findstr :5210` to find the dashboard PID, or " +
      "`node .claude/hooks/run-status.mjs` to see loop PIDs, then `taskkill /PID <pid> /F`.");
  }

  // 2. Real (token-spending) run launches — confirm with the user.
  if (/--real\b/.test(cmd) && /run\.mjs|loop\.js|npm run mutate/i.test(cmd)) {
    decide("ask",
      "This launches a REAL run that spends tokens: every round evaluates #tasks × replicates × models " +
      "cells plus one mutator-model call. Gauge first with --rounds 2 --replicates 3 if this is a new " +
      "suite. Confirm the launch?");
  }

  // 3. Deleting data stores.
  const deleteVerb = /\b(rm|del|rmdir|erase|remove-item|ri)\b/i.test(cmd) || /git\s+clean\b[^\n]*-[a-z]*x/i.test(cmd);
  const storeTarget = /mutator\.db|[\\\/"'\s](genomes|evals|mutator-work)\b|[\\\/"'\s]data[\\\/"'\s]/i.test(cmd) ||
    /git\s+clean\b[^\n]*-[a-z]*x/i.test(cmd); // git clean -x sweeps gitignored data/ wholesale
  if (deleteVerb && storeTarget) {
    const stores = discoverStores();
    const rows = stores.flatMap((s) => runningRuns(s));
    if (rows.length) {
      const procs = await loopProcesses(4000);
      if (procs.length) {
        decide("deny",
          `A run is ACTIVE (run ${rows[0].id}, loop PID ${procs[0].pid}) and is writing these stores. ` +
          "Stop it first (dashboard POST /api/control {action:'stop', runId}) — deleting under it corrupts the run.");
      }
      decide("ask",
        `DB rows claim run ${rows[0].id} is 'running' (probably a crashed loop — no live process found). ` +
        "Deleting stores discards resumable state (content-addressed evals + genome lineage). Proceed?");
    }
    decide("ask",
      "This deletes mutation-run state (mutator.db / genomes / evals are a content-addressed cache — " +
      "deleting them forces full re-evaluation on the next run). Proceed?");
  }

  process.exit(0);
} catch {
  process.exit(0); // never block a tool call on a guard failure
}
