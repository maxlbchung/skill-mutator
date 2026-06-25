#!/usr/bin/env node
// Deterministic, zero-spend stand-in for the mutator agent (SKILL_EVAL_MUTATOR_BIN). Implements the
// single-change contract: `mutate --in <dir> --out <dir> --history <file>` -> edit a copy of the
// skill and print {"summary","reasoning"} JSON.
//
// It plays a scripted hill-climb against the demo clean-normalize genome so the loop exercises every
// path deterministically:
//   1. if a normalization rule is missing from rules.json -> enable it          (eval improves -> KEPT)
//   2. else if SKILL.md has a "<!-- filler" line          -> delete it          (cost drops  -> KEPT)
//   3. else                                                -> remove a rule      (eval drops  -> REJECTED)
// so you see eval-driven keeps, cost-driven keeps, then a regression rejected with a negative delta.

import fs from "node:fs";
import path from "node:path";

const RULES = ["trim", "lower", "dropblank", "dedupe"];

function args() {
  const a = process.argv.slice(2);
  const flags = {};
  for (let i = 1; i < a.length; i++) if (a[i].startsWith("--")) flags[a[i].slice(2)] = a[++i];
  return { sub: a[0], flags };
}

function emit(summary, reasoning) {
  process.stdout.write(JSON.stringify({ summary, reasoning }) + "\n");
  process.exit(0);
}

function readRules(dir) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, "rules.json"), "utf-8"));
    return Array.isArray(r) ? r : [];
  } catch {
    return [];
  }
}

function mutate({ in: inDir, out: outDir }) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(inDir, outDir, { recursive: true });

  const rulesPath = path.join(outDir, "rules.json");
  const rules = readRules(outDir);
  const missing = RULES.find((r) => !rules.includes(r));
  if (missing) {
    rules.push(missing);
    fs.writeFileSync(rulesPath, JSON.stringify(rules) + "\n");
    emit(`enable the "${missing}" normalization rule`, `${missing} is in the canonical pipeline but missing from rules.json, so the skill under-normalizes; enabling it should raise eval.`);
  }

  const skillPath = path.join(outDir, "SKILL.md");
  const lines = fs.readFileSync(skillPath, "utf-8").split("\n");
  const idx = lines.findIndex((l) => l.includes("<!-- filler"));
  if (idx >= 0) {
    lines.splice(idx, 1);
    fs.writeFileSync(skillPath, lines.join("\n"));
    emit("delete a filler line from SKILL.md", "the line carries no instruction; removing it shrinks the skill body and lowers cost without changing behavior.");
  }

  // Nothing left to improve -> try removing a rule (a regression, to be rejected).
  if (rules.length > 0) {
    const dropped = rules.pop();
    fs.writeFileSync(rulesPath, JSON.stringify(rules) + "\n");
    emit(`remove the "${dropped}" rule (experiment)`, `testing whether ${dropped} is load-bearing; expected to lower eval.`);
  }
  emit("no-op", "nothing left to change.");
}

const { sub, flags } = args();
if (sub === "mutate") mutate(flags);
else {
  process.stderr.write(`fake-mutator: unknown subcommand ${sub}\n`);
  process.exit(2);
}
