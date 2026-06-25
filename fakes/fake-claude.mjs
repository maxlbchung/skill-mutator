#!/usr/bin/env node
// A deterministic, zero-spend stand-in for `claude -p` (point SKILL_EVAL_CLAUDE_BIN at this) used to
// verify the whole build -> grade -> metrics -> fitness -> merge-loop pipeline offline. It is purpose-
// built for the demo clean-csv-normalize suite (demo/suites/clean-{train,test}): it reads original.csv
// from the cell cwd and writes output/cleaned.csv, applying the normalization rules the GENOME ships
// in ./skill/rules.json. Control cells (no ./skill/) apply no rules -> a messy deliverable -> low
// score; skill cells apply the listed rules -> higher score, more rules -> higher still. So a mutation
// that adds a rule genuinely raises capability, exactly as a real claude reading the skill would.
//
// The skill-eval supervisor spawns us as: -p <prompt> --model <id> --output-format stream-json
// --verbose --disable-slash-commands --max-turns N --dangerously-skip-permissions  (cwd = the cell
// dir, our stdout -> stream.jsonl). We emit the minimal stream-json the harness needs: one assistant
// event (a tool_use -> steps=1) + a terminal result event with token usage.

import fs from "node:fs";
import path from "node:path";

const RULES = ["trim", "lower", "dropblank", "dedupe"]; // canonical order; matches grader + fake-mutator

function parseRows(text) {
  const rows = [];
  for (let line of text.split("\n")) {
    line = line.replace(/\r$/, "");
    if (line === "") continue; // truly-empty line = file formatting, not a data row
    rows.push(line.split(","));
  }
  return rows;
}

function normalize(rows, rules) {
  let out = rows;
  if (rules.includes("trim")) out = out.map((r) => r.map((c) => c.trim()));
  if (rules.includes("lower")) out = out.map((r) => r.map((c) => c.toLowerCase()));
  if (rules.includes("dropblank")) out = out.filter((r) => r.some((c) => c !== ""));
  if (rules.includes("dedupe")) {
    const seen = new Set();
    out = out.filter((r) => {
      const k = JSON.stringify(r); // collision-proof, printable row key
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return out;
}

function readRules(cwd) {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(cwd, "skill", "rules.json"), "utf-8"));
    return Array.isArray(arr) ? arr.filter((r) => RULES.includes(r)) : [];
  } catch {
    return []; // no/invalid rules.json -> behaves like control (degenerate skill)
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function skillBytes(cwd) {
  try {
    return fs.statSync(path.join(cwd, "skill", "SKILL.md")).size;
  } catch {
    return 0;
  }
}

function main() {
  const cwd = process.cwd();
  const isSkill = fs.existsSync(path.join(cwd, "skill"));
  const rules = isSkill ? readRules(cwd) : [];

  try {
    const inPath = path.join(cwd, "original.csv");
    if (fs.existsSync(inPath)) {
      const produced = normalize(parseRows(fs.readFileSync(inPath, "utf-8")), rules);
      // The build prompt tells the agent to write to output/<required>, so the grader reads
      // output/cleaned.csv. Mirror that here so the fake and a real claude land in one place.
      const outDir = path.join(cwd, "output");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "cleaned.csv"), produced.map((r) => r.join(",")).join("\n") + "\n");
    }
  } catch {
    /* a write failure still emits a result; the grader handles a missing deliverable */
  }

  // Deterministic, content-sensitive accounting so the composite is genuinely multi-dimensional:
  //  - COST tracks the skill body size (cache-write of SKILL.md), so tightening the skill lowers cost;
  //  - STEPS = one tool_use per applied rule, so enabling a rule adds a step (a small penalty against
  //    its eval gain). Control cells (no skill) are cheap and stepless.
  const usage = {
    input_tokens: 500,
    cache_creation_input_tokens: skillBytes(cwd),
    cache_read_input_tokens: 0,
    output_tokens: 200,
  };
  const steps = Array.from({ length: rules.length }, (_, i) => ({ type: "tool_use", id: `call_${i}`, name: "Edit" }));

  emit({ type: "assistant", message: { id: "m1", usage, content: steps } });
  emit({ type: "result", subtype: "success", is_error: false, duration_ms: 25, usage });
  process.exit(0);
}

main();
