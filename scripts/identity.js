// Content identities for anything that can change an evaluation without changing the genome hash.
// These hashes deliberately cover suite bytes, the local evaluator implementation, build-agent
// implementation/revision, and execution limits. A cached score is reusable only when this whole
// contract matches.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVAL_PROTOCOL_FILES = [
  "scripts/eval/cells.js",
  "scripts/eval/cost.js",
  "scripts/eval/evaluate.js",
  "scripts/eval/prompts.js",
  "scripts/eval/runner.js",
  "scripts/eval/scheduler.js",
  "scripts/eval/snapshot.js",
  "scripts/eval/stream-metrics.js",
  "scripts/eval/suite.js",
  "scripts/eval/supervisor.js",
  "scripts/evaluator.js",
  "scripts/score.js",
];
const OPTIMIZER_PROTOCOL_FILES = [
  "agents/claude-mutator.mjs",
  "agents/skill-authoring/SKILL.md",
  "agents/skill-authoring/scoring.md",
  "agents/skill-authoring/scripts.md",
  "agents/skill-authoring/structure.md",
  "scripts/critic.js",
  "scripts/loop.js",
  "scripts/meta-skill.js",
  "scripts/mutate.js",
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

export function suiteContentHash(suiteDir) {
  return contentHash(walk(suiteDir), suiteDir);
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

function commandFingerprint(configured, revision) {
  let implementationHash = null;
  let version = null;
  try {
    const abs = path.resolve(configured);
    if (fs.statSync(abs).isFile()) implementationHash = sha256(fs.readFileSync(abs));
  } catch {}
  if (!implementationHash) {
    try {
      const r = spawnSync(configured, ["--version"], { encoding: "utf-8", windowsHide: true, timeout: 5000 });
      version = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim() || `exit:${r.status ?? "error"}`;
    } catch (e) { version = `unavailable:${e.code ?? e.message}`; }
  }
  return sha256(stableJson({ configured, implementationHash, version, revision: revision || null }));
}

export function buildAgentFingerprint() {
  return commandFingerprint(
    process.env.SKILL_EVAL_CLAUDE_BIN || "claude",
    process.env.SKILL_EVAL_BUILD_AGENT_REVISION
  );
}

export function mutatorAgentFingerprint() {
  return commandFingerprint(
    process.env.SKILL_EVAL_MUTATOR_BIN || "agents/claude-mutator.mjs",
    process.env.SKILL_EVAL_MUTATOR_AGENT_REVISION
  );
}

export function evaluationFingerprint({ suiteHash, maxTurns, buildTimeoutMs, buildHeartbeatMs }) {
  return sha256(stableJson({
    version: 1,
    suiteHash,
    evaluatorProtocolHash: evaluatorProtocolHash(),
    buildAgentFingerprint: buildAgentFingerprint(),
    maxTurns,
    buildTimeoutMs,
    buildHeartbeatMs,
  }));
}

export function solveIdentity({ suiteHash, mutatorModel, maxTurns, solveAttempts, buildTimeoutMs, buildHeartbeatMs, pricingHash }) {
  return sha256(stableJson({
    version: 1,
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
