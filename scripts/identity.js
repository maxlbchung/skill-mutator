// Content identities for anything that can change an evaluation without changing the genome hash.
// These hashes deliberately cover suite bytes, the local evaluator implementation, build-agent
// implementation/revision, and execution limits. A cached score is reusable only when this whole
// contract matches.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isolationIdentity } from "./agent-env.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVAL_PROTOCOL_FILES = [
  "scripts/agent-env.js",
  "scripts/eval/cells.js",
  "scripts/eval/evaluate.js",
  "scripts/eval/prompts.js",
  "scripts/eval/runner.js",
  "scripts/eval/scheduler.js",
  "scripts/eval/snapshot.js",
  "scripts/eval/stream-metrics.js",
  "scripts/eval/suite.js",
  "scripts/eval/supervisor.js",
  "scripts/eval/workspace.js",
  "scripts/evaluator.js",
  "scripts/sandbox/index.js",
  "scripts/sandbox/none.js",
  "scripts/sandbox/omnibox.js",
  "scripts/sandbox/watchdog.js",
  "scripts/suite-contract.js",
];
// score.js and eval/cost.js are here, not above: they only reduce stored cells, so changing them must fork
// the run but never re-pay for the measurements.
const OPTIMIZER_PROTOCOL_FILES = [
  "agents/claude-mutator.mjs",
  "agents/skill-authoring/SKILL.md",
  "agents/skill-authoring/scoring.md",
  "agents/skill-authoring/scripts.md",
  "agents/skill-authoring/structure.md",
  "scripts/agent-env.js",
  "scripts/champion.js",
  "scripts/critic.js",
  "scripts/diff.js",
  "scripts/eval/cost.js",
  "scripts/formulas.js",
  "scripts/genome.js",
  "scripts/loop.js",
  "scripts/memo-guard.js",
  "scripts/meta-skill.js",
  "scripts/mutate.js",
  "scripts/score.js",
  "scripts/solve.js",
  "scripts/strategies/branching.js",
  "scripts/strategies/gate.js",
  "scripts/strategies/greedy.js",
  "scripts/strategies/index.js",
  "scripts/strategies/noise.js",
  "scripts/strategies/population.js",
];

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function contentHash(files, baseDir) {
  const h = crypto.createHash("sha256");
  for (const rel of [...files].sort()) {
    h.update(rel.split(path.sep).join("/"));
    h.update("\0");
    h.update(fs.readFileSync(path.join(baseDir, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__" || entry.name === ".git" || entry.name === "node_modules") continue;
      walk(full, base, out);
    } else if (entry.isFile() && !/\.(?:pyc|pyo)$/i.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

export const suiteFiles = (suiteDir) => walk(suiteDir);

export function suiteContentHash(suiteDir, files = suiteFiles(suiteDir)) {
  return contentHash(files, suiteDir);
}

let protocolHash = null;
export function evaluatorProtocolHash() {
  if (!protocolHash) protocolHash = contentHash(EVAL_PROTOCOL_FILES, ROOT);
  return protocolHash;
}

let optimizerHash = null;
export function optimizerProtocolHash() {
  if (!optimizerHash) optimizerHash = contentHash(OPTIMIZER_PROTOCOL_FILES, ROOT);
  return optimizerHash;
}

// `<command> --version`, once per process. A probe that fails must stop the launch: hashed as a "version"
// (as a slow cold start used to be) it is a new identity, i.e. a full paid re-evaluation of everything.
const versions = new Map();
function commandVersion(configured) {
  if (!versions.has(configured)) {
    let r;
    for (let tries = 0; tries < 2; tries++) {
      r = spawnSync(configured, ["--version"], { encoding: "utf-8", windowsHide: true, timeout: 30_000 });
      if (!r.error) break;
    }
    const version = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
    if (r.error || r.status !== 0 || !version) {
      throw new Error(`cannot identify the agent "${configured}": \`${configured} --version\` ${r.error ? `failed (${r.error.code ?? r.error.message})` : `exited ${r.status}`}. Is it installed and on PATH?`);
    }
    versions.set(configured, version);
  }
  return versions.get(configured);
}

const scriptFile = (configured) => { const abs = path.resolve(ROOT, configured); try { return fs.statSync(abs).isFile() ? abs : null; } catch { return null; } };

function commandFingerprint(configured, revision, extra = {}) {
  const file = scriptFile(configured);
  return sha256(stableJson({
    configured,
    implementationHash: file ? sha256(fs.readFileSync(file)) : null,
    version: file ? null : commandVersion(configured),
    revision: revision || null,
    ...extra,
  }));
}

const buildAgent = () => process.env.SKILL_EVAL_CLAUDE_BIN || "claude";

// The version evaluations are fingerprinted under, to hold each cell's own report against; null for a
// scripted stand-in, which has none.
export const buildAgentVersion = () => (scriptFile(buildAgent()) ? null : commandVersion(buildAgent()));

export function buildAgentFingerprint() {
  return commandFingerprint(buildAgent(), process.env.SKILL_EVAL_BUILD_AGENT_REVISION, { isolation: isolationIdentity() });
}

export function mutatorAgentFingerprint() {
  return commandFingerprint(
    process.env.SKILL_EVAL_MUTATOR_BIN || "agents/claude-mutator.mjs",
    process.env.SKILL_EVAL_MUTATOR_AGENT_REVISION,
    // How agents/claude-mutator.mjs confines its claude (SKILL_EVAL_MUTATOR_PERMISSIONS) and what settings
    // it loads: both decide what the mutator can see.
    { isolation: isolationIdentity(), permissions: process.env.SKILL_EVAL_MUTATOR_PERMISSIONS || "container" }
  );
}

export function evaluationFingerprint({ suiteHash, maxTurns, buildTimeoutMs, buildHeartbeatMs, sandbox = "none", omnigent = null }) {
  return sha256(stableJson({
    version: 2,
    sandbox: sandbox === "none" ? "none" : { mode: sandbox, config: omnigent ?? null },
    suiteHash,
    evaluatorProtocolHash: evaluatorProtocolHash(),
    buildAgentFingerprint: buildAgentFingerprint(),
    maxTurns,
    buildTimeoutMs,
    buildHeartbeatMs,
  }));
}

export function solveIdentity({ suiteHash, mutatorModel, maxTurns, solveAttempts, buildTimeoutMs, buildHeartbeatMs, sandbox = "none", omnigent = null, pricingHash }) {
  return sha256(stableJson({
    version: 2,
    sandbox: sandbox === "none" ? "none" : { mode: sandbox, config: omnigent ?? null },
    suiteHash,
    mutatorModel,
    maxTurns,
    solveAttempts,
    evaluatorProtocolHash: evaluatorProtocolHash(),
    buildAgentFingerprint: buildAgentFingerprint(),
    buildTimeoutMs,
    buildHeartbeatMs,
    pricingHash,
  }));
}
