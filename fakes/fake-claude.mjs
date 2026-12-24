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
// --verbose --disable-slash-commands --max-turns N --dangerously-skip-permissions (plus isolation flags),
// prompt on stdin, cwd = an anonymous workspace, our stdout -> stream.jsonl. We emit the minimal
// stream-json the harness needs: one assistant event (a thinking block + tool_use steps) + a terminal
// result event with token usage.
//
// STRONG MODE (the solve phase's "capable mutator model"): when --model matches
// SKILL_EVAL_FAKE_STRONG_MODEL (default claude-opus-4-8), ALL rules are applied even with no ./skill/
// present — a bare-task control cell still yields a perfect deliverable, like a strong model solving
// the task unaided. Scriptable imperfection for the solve retry/abort paths (attempt index parsed
// from the cell dir's /attempt-<k>/ segment, task from its name; the supervisor passes the cell dir to
// scripted agents, and only to them, as SKILL_EVAL_FAKE_CELL):
//   SKILL_EVAL_FAKE_SOLVE_FLAKY_TASK + SKILL_EVAL_FAKE_SOLVE_PASS_AT=<k> — that task skips `dedupe`
//     (imperfect) until attempt k, then solves — exercises the per-task retry;
//   SKILL_EVAL_FAKE_SOLVE_FAIL_TASK — that task ALWAYS skips `dedupe` — exercises the abort.
// OUTAGE: while the file named by SKILL_EVAL_FAKE_OUTAGE exists, every cell ends the way the real CLI ends
// when the API is overloaded.

import fs from "node:fs";
import path from "node:path";

const argOf = (n) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? null : process.argv[i + 1];
};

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

// The task id from the cell dir name (<model>__<condition>__<task>__<replicate>, cells.js) and the
// solve attempt index from the /attempt-<k>/ work-dir segment — the scripting knobs key on both.
function cellIdentity(cell = process.env.SKILL_EVAL_FAKE_CELL ?? "") {
  const parts = path.basename(cell).split("__");
  const task = parts.length >= 4 ? parts[parts.length - 2] : null;
  const m = /[\\/]attempt-(\d+)[\\/]/.exec(cell + path.sep);
  return { task, attempt: m ? Number(m[1]) : null };
}

function strongRules() {
  const { task, attempt } = cellIdentity();
  if (task && task === process.env.SKILL_EVAL_FAKE_SOLVE_FAIL_TASK) return RULES.filter((r) => r !== "dedupe");
  if (task && task === process.env.SKILL_EVAL_FAKE_SOLVE_FLAKY_TASK) {
    const passAt = Number(process.env.SKILL_EVAL_FAKE_SOLVE_PASS_AT ?? 1);
    if (attempt == null || attempt < passAt) return RULES.filter((r) => r !== "dedupe");
  }
  return [...RULES];
}

function main() {
  if (process.env.SKILL_EVAL_FAKE_OUTAGE && fs.existsSync(process.env.SKILL_EVAL_FAKE_OUTAGE)) {
    emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: 529, result: "API Error: 529 Overloaded" });
    process.exit(1);
  }
  const cwd = process.cwd();
  const isSkill = fs.existsSync(path.join(cwd, "skill"));
  const strong = argOf("--model") === (process.env.SKILL_EVAL_FAKE_STRONG_MODEL ?? "claude-opus-4-8");
  const rules = strong ? strongRules() : isSkill ? readRules(cwd) : [];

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
  // A thinking block narrating the plan — exercises the thinking-preserving excerpt path
  // (excerptStream keepThinking) end-to-end, in both normal and strong mode.
  const thinking = { type: "thinking", thinking: `plan: apply ${rules.length ? rules.join(" → ") : "no rules"} to original.csv, then write output/cleaned.csv` };

  emit({ type: "assistant", message: { id: "m1", usage, content: [thinking, ...steps] } });
  emit({ type: "result", subtype: "success", is_error: false, duration_ms: 25, usage });
  process.exit(0);
}

main();
