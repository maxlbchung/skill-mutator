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
  // A repeated flag (--ref <dir> --ref <dir>) accumulates into an array; single flags stay scalar.
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith("--")) continue;
    const k = a[i].slice(2);
    const v = a[++i];
    if (k in flags) flags[k] = [].concat(flags[k], v);
    else flags[k] = v;
  }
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

function mutate({ in: inDir, out: outDir, ref }) {
  const refs = ref == null ? [] : [].concat(ref);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(inDir, outDir, { recursive: true });

  // v4 merge: if any --ref parents were supplied, adopt the UNION of the base's + every ref's rule
  // sets in one shot. That gives the loop a deterministic "crossover child" for testing without
  // depending on the fake's usual scripted path.
  if (refs.length) {
    const rules1 = readRules(outDir);
    const merged = [...new Set([...rules1, ...refs.flatMap((r) => readRules(r))])];
    if (merged.length !== rules1.length) {
      fs.writeFileSync(path.join(outDir, "rules.json"), JSON.stringify(merged) + "\n");
      const added = merged.filter((r) => !rules1.includes(r));
      emit(
        `crossover: adopt ${refs.length > 1 ? `${refs.length} ref parents'` : "parent2's"} rule${added.length === 1 ? "" : "s"} (${added.join(", ")})`,
        `the ref parent${refs.length > 1 ? "s use" : " uses"} rules the base lacks; taking the union should either raise eval (more normalization coverage) or leave it flat.`
      );
    }
    // No new rule from any ref → fall through to the standard scripted path.
  }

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

// Deterministic distill (pipeline §3): count verdicts in the attempt log and write a fixed-shape
// lessons file, so the loop's distillation path is exercised with zero spend.
function distill({ history, out }) {
  let text = "";
  try { text = fs.readFileSync(history, "utf-8"); } catch {}
  const kept = (text.match(/— KEPT/g) || []).length;
  const rejected = (text.match(/— REJECTED/g) || []).length;
  fs.writeFileSync(
    out,
    `- so far ${kept} attempt(s) were KEPT and ${rejected} REJECTED on this suite.\n` +
      `- (fake lesson) enabling missing normalization rules gets kept; removing rules gets rejected.\n`
  );
  process.exit(0);
}

const { sub, flags } = args();
if (sub === "mutate") mutate(flags);
else if (sub === "distill") distill(flags);
else {
  process.stderr.write(`fake-mutator: unknown subcommand ${sub}\n`);
  process.exit(2);
}
