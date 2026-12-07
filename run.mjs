#!/usr/bin/env node
// Single-command launcher for the skill mutator (v2 — self-contained, no skill-eval at runtime). It
// wires the env seams (data dir, build agent, mutator agent) and then runs the merge loop — so you
// never have to export env vars by hand. Default mode is a zero-spend DRY run with the fakes; pass
// --real to spend tokens (real `claude` builds the cells, agents/claude-mutator.mjs drives the edits).
//
//   node run.mjs [--real] [--data-dir <dir>] [--serve] [--no-serve] [--sandbox none|omnigent] \
//                [--skill-dir <seed>] --suite <suite> --val <suite> [--holdout <suite>] \
//                [--model <id>] [--mutator-model <id>] [--replicates N] [--rounds N] [--run-nonce <id>] [--keep]
//   node run.mjs --test-run <runId> --suite <suite> [--tests N] [--real]   # test the run's champion lineage on demand
//
// Three-way split (the only supported layout): --suite (train) is the mutator's evidence, --val
// (validation, required + distinct) ranks candidates and gates KEEP/REJECT, test is on-demand only.
//
// A loop run AUTO-STARTS the dashboard (reusing one already on the configured port) so it's watchable
// without a separate --serve; pass --no-serve to suppress that (the dashboard does this for runs it spawns).
// --run-nonce forces a brand-new run id even with identical settings (the "New run" launcher uses it).
//
// All loop flags (everything after the launcher flags) pass straight through to scripts/loop.js; see
// config.json for their defaults. Examples:
//   node run.mjs --suite clean-train --val clean-val --holdout clean-test          # dry run of the demo
//   node run.mjs --real --suite clean-train --val clean-val --holdout clean-test --replicates 5 --rounds 6
//   node run.mjs --serve                                           # just the dashboard over mutator.db
//
// --serve starts the dashboard server over the unified mutator.db (poll-the-DB liveness) and, unless
// combined with a --suite, does NOT run the loop — it just serves. With a --suite, the loop runs and
// the server stays up afterward so you can inspect the run.
//
// Env override still works: any seam you set yourself (SKILL_EVAL_DATA_DIR, SKILL_EVAL_CLAUDE_BIN,
// SKILL_EVAL_MUTATOR_BIN) takes precedence over the launcher's defaults.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Keep Windows awake while a REAL run is in flight — a sleep mid-build severs the API stream
// ("Connection closed mid-response" failed cells). A detached PowerShell child holds
// SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) and waits on our PID; the OS
// releases the state the moment the child exits (even if we crash), so nothing to clean up.
// Display may still sleep — only system suspend is inhibited.
function stayAwake() {
  if (process.platform !== "win32") return;
  const ps =
    `Add-Type -Name P -Namespace Win32 -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; ` +
    // 0x80000003 = ES_CONTINUOUS | ES_SYSTEM_REQUIRED (decimal: PS 5.1 parses hex literals as Int32)
    `[Win32.P]::SetThreadExecutionState([uint32]2147483651) | Out-Null; ` +
    `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue`;
  spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", detached: true }).unref();
  console.log("[run] system sleep inhibited for the duration of this run");
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const has = (n) => process.argv.includes(n);

const real = has("--real");
const serve = has("--serve");
const suite = arg("--suite");

// Data dir (the mutator's unified store: mutator.db + genomes/ + evals/). Precedence: --data-dir >
// SKILL_EVAL_DATA_DIR > config.json "dataDir" > ./data. data/ itself is a CONTAINER of stores
// (data/<name>/mutator.db) — config.json names the active one so a flagless launch can never
// create a store at the container root. Resolved to absolute.
function configuredDataDir() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf-8")).dataDir || null; }
  catch { return null; }
}
const dataDir = path.resolve(ROOT,
  arg("--data-dir") || process.env.SKILL_EVAL_DATA_DIR || configuredDataDir() || "data");
process.env.SKILL_EVAL_DATA_DIR = dataDir;

// Build + mutator agents. Env you set yourself wins; otherwise pick fakes (dry) or real (--real).
// Paths MUST be absolute: the build agent is spawned with cwd set to a cell dir. The zero-spend
// stand-ins live in fakes/; the REAL mutator driver (drives `claude -p`) lives in agents/.
const fakesDir = path.join(ROOT, "fakes");
const fake = (f) => path.join(fakesDir, f);
const agent = (f) => path.join(ROOT, "agents", f);
// Is an inherited bin path one of OUR fakes? A --real run must not keep a fake it inherited from a parent
// (the dashboard server is itself a dry `run.mjs --serve`, so its env carries the fakes; a child run it
// spawns would otherwise inherit them and silently mutate with the fake — real builds, fake edits). We
// treat such an inherited fake as "unset" so --real forces the real agent, while still honouring a genuine
// custom override the user set to a NON-fake path.
// Case-insensitive on Windows: an inherited "c:\…\fakes\…" vs a resolved "C:\…" (drive-letter or folder
// case) names the same fake, and a case-sensitive compare would let it slip through the guard.
const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
const isFake = (p) => { try { return !!p && fold(path.resolve(p)).startsWith(fold(path.resolve(fakesDir) + path.sep)); } catch { return false; } };
if (real) {
  if (!process.env.SKILL_EVAL_MUTATOR_BIN || isFake(process.env.SKILL_EVAL_MUTATOR_BIN))
    process.env.SKILL_EVAL_MUTATOR_BIN = agent("claude-mutator.mjs");
  // unset / fake -> the supervisor uses the real `claude` for builds (a genuine custom build bin is kept)
  if (!process.env.SKILL_EVAL_CLAUDE_BIN || isFake(process.env.SKILL_EVAL_CLAUDE_BIN))
    delete process.env.SKILL_EVAL_CLAUDE_BIN;
} else {
  if (!process.env.SKILL_EVAL_CLAUDE_BIN) process.env.SKILL_EVAL_CLAUDE_BIN = fake("fake-claude.mjs");
  if (!process.env.SKILL_EVAL_MUTATOR_BIN) process.env.SKILL_EVAL_MUTATOR_BIN = fake("fake-mutator.mjs");
}

console.log(`[run] mode=${real ? "REAL — spends tokens" : "dry — fakes, zero spend"}`);
console.log(`[run] data-dir=${dataDir}`);
console.log(`[run] build-agent=${process.env.SKILL_EVAL_CLAUDE_BIN || "claude (real)"}`);
console.log(`[run] mutator-agent=${process.env.SKILL_EVAL_MUTATOR_BIN}`);
console.log("");

// Import AFTER the env is set (config.js reads SKILL_EVAL_DATA_DIR at module load).
// Bring up the dashboard when asked (--serve) OR automatically whenever we're about to run a loop, so a
// mutation is always watchable without a separate `run.mjs --serve`. Suppressed by --no-serve — which the
// dashboard passes to the children IT spawns, since their parent dashboard is already serving.
const noServe = has("--no-serve");
const wantDashboard = serve || (!!suite && !noServe);

// Probe an already-running skill-mutator dashboard on `port`; reuse it instead of starting a duplicate.
async function dashboardAlive(port) {
  return await new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/health", timeout: 600 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => { try { resolve(JSON.parse(body)?.service === "skill-mutator"); } catch { resolve(false); } });
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

let server = null;
if (wantDashboard) {
  const { loadConfig, DB_PATH } = await import(pathToFileURL(path.join(ROOT, "scripts", "config.js")).href);
  const cfg = loadConfig();
  if (await dashboardAlive(cfg.port)) {
    console.log(`[run] dashboard already up — view at http://localhost:${cfg.port}  (db: ${DB_PATH})\n`);
    server = { reused: true, port: cfg.port };
  } else {
    const { startServer } = await import(pathToFileURL(path.join(ROOT, "scripts", "server.js")).href);
    const { openDb } = await import(pathToFileURL(path.join(ROOT, "scripts", "db.js")).href);
    const db = openDb(DB_PATH);
    const { port } = await startServer(db, cfg);
    console.log(`[run] dashboard on http://localhost:${port}  (db: ${DB_PATH})\n`);
    server = { db, port };
  }
}

// --test-run <runId>: the on-demand test runner (scripts/test-run.js) instead of the mutation loop —
// evaluate the run's current champion on --suite and append a row to its test timeline. Same env seams
// as the loop (dry = fake build agent, --real = real claude), so a dry store tests dry.
const testRunId = arg("--test-run");
if (real && (testRunId || suite)) stayAwake();
if (testRunId) {
  const { runTest } = await import(pathToFileURL(path.join(ROOT, "scripts", "test-run.js")).href);
  await runTest();
  if (server?.db) console.log(`\n[run] test done — dashboard still serving on http://localhost:${server.port} (Ctrl+C to stop)`);
} else if (suite || !serve) {
  const { runLoop } = await import(pathToFileURL(path.join(ROOT, "scripts", "loop.js")).href);
  await runLoop();
  if (server?.db) console.log(`\n[run] loop done — dashboard still serving on http://localhost:${server.port} (Ctrl+C to stop)`);
  else if (server?.reused) console.log(`\n[run] loop done — view it on the running dashboard at http://localhost:${server.port}`);
}
