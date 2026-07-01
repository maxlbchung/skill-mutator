// A resettable spawn watchdog shared by the sandbox launchers (none.js, omnibox.js) so the kill
// semantics are IDENTICAL across modes (the §7 "same run() contract" guarantee). Two shapes:
//
//   flat:      a single INITIAL deadline (timeoutMs) — the historical behavior. Every eval spawn uses
//              this (they pass no heartbeat), so their timeout handling is byte-for-byte unchanged.
//   heartbeat: an INITIAL deadline (timeoutMs) that governs ONLY until the watched log is first written
//              past its baseline; after that a SMALLER heartbeat (heartbeatMs) governs, reset on every
//              subsequent write. The mutate step passes its live transcript as heartbeatFile, so a
//              mutator that keeps STREAMING output runs as long as it makes progress (past the old flat
//              budget), while one that goes SILENT is killed heartbeatMs after its last write instead of
//              burning the whole inflated initial budget. This is the fix for the observed failure mode:
//              the agent emits its "no stdin" warning at ~3s, then nothing — a flat 300s budget waited
//              the full 5 minutes; the heartbeat kills it ~heartbeatMs after that last write.
//
// The file is POLLED (by size), not fs.watch'd — polling is robust cross-platform (fs.watch is flaky on
// Windows and network drives) and 2s granularity is irrelevant against minute-scale timeouts. The FIRST
// observation only seeds the baseline (no reset), so the transcript header claude-mutator writes at spawn
// doesn't consume the initial grace; only genuine growth after it (the agent's own output) drives resets.

import fs from "node:fs";

const POLL_MS = 2000;

// { timeoutMs, heartbeatMs?, heartbeatFile?, onExpire } -> { stop() }. onExpire fires at most once when a
// deadline passes; the caller does the actual kill. stop() must be called on normal exit to clear timers.
export function startWatchdog({ timeoutMs, heartbeatMs, heartbeatFile, onExpire }) {
  if (!timeoutMs || timeoutMs <= 0) return { stop() {} };

  // No heartbeat requested → the historical single-shot timeout (unchanged for every eval spawn).
  if (!heartbeatMs || heartbeatMs <= 0 || !heartbeatFile) {
    const t = setTimeout(onExpire, timeoutMs);
    return { stop() { clearTimeout(t); } };
  }

  let deadline = Date.now() + timeoutMs; // INITIAL: governs until the log first grows past baseline
  let baseline = null;                   // seeded on the first poll; the header write is NOT an "update"
  let done = false;
  const size = () => { try { return fs.statSync(heartbeatFile).size; } catch { return -1; } };
  const poll = setInterval(() => {
    if (done) return;
    const s = size();
    if (baseline === null) baseline = s;                                              // seed, no reset
    else if (s !== baseline) { baseline = s; deadline = Date.now() + heartbeatMs; }    // grew → heartbeat
    if (Date.now() >= deadline) { done = true; clearInterval(poll); onExpire(); }
  }, POLL_MS);
  return { stop() { done = true; clearInterval(poll); } };
}
