// ─── ADAPTED from skill-eval ────────────────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/supervisor.js @ f5fa677 (2026-06-15). LOCAL DIVERGENCE (merge by hand on
// re-sync): the agent runs isolated (../agent-env.js) in a workspace apart from the cell's artifact dir,
// gets its prompt on stdin, and is not cut off while its background work is still running. Honors
// SKILL_EVAL_CLAUDE_BIN; the scheduler (§7) routes the spawn OF this supervisor through the launcher.
// ────────────────────────────────────────────────────────────────────────────────────────────────
//
// Per-cell build supervisor (design §3, §7). One of these runs per cell, spawned by
// scheduler.js. It runs a single `claude -p` build in --cwd (the agent's workspace) and produces
// FILES ONLY, in --cell-dir — stream.jsonl (the feed), stderr.log, supervisor.log, and a terminal
// .done/.failed marker. It never touches the DB and writes no shared results file, so
// there is no lock contention (the orchestrator parses stream.jsonl once at build-end).
//
// Usage:
//   node supervisor.js --cell-dir <dir> --cwd <dir> --prompt-file <path> --model <id> [--max-turns 50]

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parseStreamMetrics } from "./stream-metrics.js";
import { agentEnv, isolationArgs } from "../agent-env.js";

const argv = process.argv.slice(2);
function flag(name, fallback = null) {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
}

const cellDir = flag("--cell-dir");
const cwd = flag("--cwd", cellDir);
const promptFile = flag("--prompt-file");
const model = flag("--model");
const maxTurns = flag("--max-turns", "50");
const progressMs = Number(flag("--progress-ms", "2000"));
const resultGraceMs = Number(flag("--result-grace-ms", "8000"));

// A test/ops seam: point at a fake or alternate claude binary without changing code.
const CLAUDE_BIN = process.env.SKILL_EVAL_CLAUDE_BIN || "claude";

if (!cellDir || !promptFile || !model) {
  console.error("Usage: node supervisor.js --cell-dir <dir> --cwd <dir> --prompt-file <path> --model <id> [--max-turns 50]");
  process.exit(2);
}

const streamPath = path.join(cellDir, "stream.jsonl");
const stderrPath = path.join(cellDir, "stderr.log");
const supervisorLog = path.join(cellDir, "supervisor.log");
const donePath = path.join(cellDir, ".done");
const failedPath = path.join(cellDir, ".failed");

function log(msg) {
  try {
    fs.appendFileSync(supervisorLog, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

let settled = false;
let finished = false;
let sawSuccessfulResultAt = null;
let timer = null;
let child = null;

// A supervisor crash must never leave the orchestrator waiting forever: write a
// terminal marker no matter what.
function handleFatal(err) {
  if (settled) return;
  settled = true;
  const reason = err?.stack || err?.message || String(err);
  log(`FATAL ${reason}`);
  try {
    fs.appendFileSync(stderrPath, `\n[supervisor fatal] ${reason}\n`);
  } catch {}
  try {
    fs.writeFileSync(failedPath, String(reason).slice(0, 1000));
  } catch {}
  try {
    fs.writeFileSync(donePath, "");
  } catch {}
  process.exit(1);
}
process.on("uncaughtException", handleFatal);
process.on("unhandledRejection", handleFatal);

function terminateProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} } // its own group
  }
}
// The launcher's watchdog kills THIS process; on Windows taskkill /T takes the agent along, elsewhere we do.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { log(`${sig} — terminating the agent`); terminateProcessTree(child?.pid); process.exit(1); });
}

function closeFd(fd) {
  try {
    fs.closeSync(fd);
  } catch {}
}

let stdoutFd = null;
let stderrFd = null;

async function finish(state, exitCode, { terminateChild = false } = {}) {
  if (finished) return;
  finished = true;
  settled = true;
  if (timer) clearInterval(timer);
  if (terminateChild && child) terminateProcessTree(child.pid);
  closeFd(stdoutFd);
  closeFd(stderrFd);
  if (state !== "complete") {
    try {
      fs.writeFileSync(failedPath, String(exitCode ?? state));
    } catch {}
  }
  fs.writeFileSync(donePath, "");
  log(`finish state=${state} exitCode=${exitCode}`);
  process.exit(exitCode ?? (state === "complete" ? 0 : 1));
}

function main() {
  if (!fs.existsSync(promptFile)) handleFatal(new Error(`prompt file not found: ${promptFile}`));
  fs.mkdirSync(cellDir, { recursive: true });
  fs.rmSync(donePath, { force: true });
  fs.rmSync(failedPath, { force: true });
  fs.writeFileSync(streamPath, "");
  fs.writeFileSync(stderrPath, "");

  // On stdin, not argv: a skill body that opens with "-" would parse as an unknown option and fail every
  // cell, and Windows caps a whole command line at 32,767 characters.
  const promptFd = fs.openSync(promptFile, "r");
  stdoutFd = fs.openSync(streamPath, "a");
  stderrFd = fs.openSync(stderrPath, "a");

  // A Node-based runner (test fake or alternate) is run under node; a real binary
  // (claude.exe) is spawned directly.
  const standIn = /\.(mjs|cjs|js)$/i.test(CLAUDE_BIN);
  const bin = standIn ? process.execPath : CLAUDE_BIN;
  const preArgs = standIn ? [CLAUDE_BIN] : [];

  log(`spawn ${bin} model=${model} maxTurns=${maxTurns} cwd=${cwd}`);
  child = spawn(
    bin,
    [
      ...preArgs,
      "-p",
      ...isolationArgs(),
      "--model",
      model,
      "--output-format",
      "stream-json",
      "--verbose",
      "--disable-slash-commands",
      "--max-turns",
      String(maxTurns),
      "--dangerously-skip-permissions",
    ],
    {
      cwd,
      // A scripted stand-in can't tell which cell it is from its cwd any more, so it is told. A real agent
      // never is.
      env: agentEnv({ standIn, extra: standIn ? { SKILL_EVAL_FAKE_CELL: cellDir } : {} }),
      stdio: [promptFd, stdoutFd, stderrFd],
      windowsHide: true,
      detached: process.platform !== "win32",
    }
  );
  closeFd(promptFd);

  // The CLI can linger after its result, so a quiet stream is ended once the grace runs out. But a result
  // is not the end while a background command is running: the CLI resumes the turn when it finishes, and
  // cutting that off graded a deliverable the agent was still producing. Growth restarts the grace; a
  // background task that never ends is bounded by the launcher's heartbeat.
  let lastSize = -1;
  timer = setInterval(async () => {
    try {
      const m = await parseStreamMetrics(streamPath);
      const { size } = fs.statSync(streamPath);
      if (size !== lastSize || m.backgroundTasks > 0) { lastSize = size; sawSuccessfulResultAt = null; }
      if (m.resultSeen && !m.failed && !m.backgroundTasks) {
        sawSuccessfulResultAt ??= Date.now();
        const grace = Number.isFinite(resultGraceMs) && resultGraceMs >= 0 ? resultGraceMs : 8000;
        if (Date.now() - sawSuccessfulResultAt >= grace) {
          log("result seen + grace elapsed → finishing complete");
          await finish("complete", 0, { terminateChild: true });
        }
      }
    } catch {}
  }, Number.isFinite(progressMs) && progressMs > 0 ? progressMs : 2000);

  child.on("error", async (error) => {
    try {
      fs.appendFileSync(stderrPath, `\n${error.stack || error.message}\n`);
    } catch {}
    log(`child error ${error.message}`);
    await finish("failed", 1);
  });

  child.on("exit", async (code) => {
    log(`child exit code=${code}`);
    await finish(code === 0 ? "complete" : "failed", code ?? 1);
  });
}

main();
