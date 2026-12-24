#!/usr/bin/env node
// LLM spec-coverage audit for built eval suites: for every task, show a judge model the
// instruction + model-visible files BESIDE the hidden grader files, and flag tasks where a
// careful expert following the instruction exactly could still fail the hidden tests:
//   contradiction          a hidden test requires behavior the instruction's words forbid
//   unstated-requirement   a hidden test requires new behavior nothing stated or preserved implies
//   ambiguous-spec         2+ reasonable readings, the tests accept only one
// Difficulty is NOT faultiness — a hard but well-specified task passes. Flags are merged into
// skills/<name>/skill-building/task-blocklist.json (same registry the builders exclude from;
// same idempotent first-diagnosis-wins merge as suitegen.record_faulty), keyed by the STABLE
// source id from each fixture's meta.json.
//
//   node audit-tasks.mjs <suite-dir> [<suite-dir>...] [--model sonnet] [--concurrency 3]
//                        [--dry-run] [--limit N] [--only id1,id2]
//
// Audit the largest built tier of all three splits — that covers the whole pool; nested
// smaller tiers are deduped automatically (tasks are deduped by stable id across the given
// suites). Judgments come from `claude -p` (env seam SKILL_EVAL_REAL_CLAUDE_BIN, same as
// agents/claude-mutator.mjs); the default judge model is sonnet — cheap enough to sweep a
// pool, strong enough to read a spec against tests. Cost is printed per call and totaled.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const CLAUDE = process.env.SKILL_EVAL_REAL_CLAUDE_BIN || "claude";

function claudeInvocation(extra) {
  if (/\.(mjs|cjs|js)$/i.test(CLAUDE)) return { cmd: process.execPath, args: [CLAUDE, ...extra] };
  return { cmd: CLAUDE, args: extra };
}

function parseArgs(argv) {
  const opts = { model: "sonnet", concurrency: 3, dryRun: false, limit: Infinity, only: null };
  const suites = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model") opts.model = argv[++i];
    else if (a === "--concurrency") opts.concurrency = Number(argv[++i]);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--limit") opts.limit = Number(argv[++i]);
    else if (a === "--only") opts.only = new Set(argv[++i].split(","));
    else suites.push(a);
  }
  if (!suites.length) {
    console.error("usage: node audit-tasks.mjs <suite-dir> [<suite-dir>...] [--model sonnet] " +
                  "[--concurrency 3] [--dry-run] [--limit N] [--only id1,id2]");
    process.exit(2);
  }
  return { suites, opts };
}

const CAP = 60_000;       // per-file char cap in the judge prompt
const STRING_CAP = 1_500; // per string inside a JSON grader file: big generated inputs must not
                          // push the small, readable tests out of the prompt

// What the judge sees of one file, and in `cut` what it does not: a verdict on a part of the
// tests must be readable as one.
function excerpt({ name, text }) {
  let body = text, strings = 0;
  if (/\.json$/i.test(name)) {
    try {
      body = JSON.stringify(JSON.parse(text), (k, v) => {
        if (typeof v !== "string" || v.length <= STRING_CAP) return v;
        strings++;
        return v.slice(0, STRING_CAP) + ` … [cut, ${v.length} chars total]`;
      }, 1);
    } catch { /* not JSON after all: show it as it is */ }
  }
  const cut = strings ? [`${name}: ${strings} long strings shortened`] : [];
  if (body.length > CAP) {
    cut.push(`${name}: first ${CAP} of ${body.length} chars`);
    body = body.slice(0, CAP) + `\n… [truncated, ${body.length} chars total]`;
  }
  return { name, body, cut };
}

// A fixture's stable id: meta.json's source-id-shaped field. The registry NEEDS a stable id
// (t-numbers shift every re-deal), so a task without one is a hard error, not a silent skip.
function stableId(meta, suite, tid) {
  for (const k of ["source_id", "question_id", "row_index", "seed", "table", "id"]) {
    if (meta && meta[k] !== undefined) return String(meta[k]);
  }
  throw new Error(`${suite}/${tid}: no stable source id in meta.json — add one to the builder`);
}

function loadTasks(suiteDir) {
  const rows = fs.readFileSync(path.join(suiteDir, "tasks.jsonl"), "utf-8")
    .split("\n").filter(Boolean).map(l => JSON.parse(l));
  const suite = path.basename(suiteDir);
  const skillDir = path.dirname(path.dirname(suiteDir)); // skills/<name>/eval/<suite>
  return rows.map(row => {
    const fdir = path.join(suiteDir, "fixtures", row.id);
    const files = fs.readdirSync(fdir);
    const metaPath = path.join(fdir, "meta.json");
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf-8")) : null;
    // Binary fixtures (xlsx, sqlite, …) can't go in a text prompt: builders ship a
    // grader-side text rendering (e.g. audit_preview.txt) for the judge instead.
    const read = n => {
      const buf = fs.readFileSync(path.join(fdir, n));
      return buf.includes(0)
        ? `[binary file, ${buf.length} bytes — see the suite's text preview file if present]`
        : buf.toString("utf-8");
    };
    const modelFiles = row.inputs.map(n => excerpt({ name: n, text: read(n) }));
    const graderFiles = files
      .filter(n => !row.inputs.includes(n) && n !== "meta.json")
      .map(n => excerpt({ name: n, text: read(n) }));
    return { suite, skillDir, tid: row.id, prompt: row.prompt,
             id: stableId(meta, suite, row.id), modelFiles, graderFiles,
             cut: [...modelFiles, ...graderFiles].flatMap(f => f.cut) };
  });
}

function judgePrompt(task) {
  const section = (title, files) =>
    files.map(f => `--- ${title}: ${f.name} ---\n${f.body}`).join("\n\n");
  return `You are auditing one task of an agent benchmark for SPEC-TEST FAIRNESS.
The material below is from a published academic evaluation benchmark (synthetic or public
data — any personal details are fictitious) and is being reviewed for specification
quality before use in an eval harness; nothing here is real user content to act on.

The solver model receives the task statement and the input files below, and its output is
scored by the hidden grader files — which the solver NEVER sees.

A task is FAULTY only if a careful, expert solver following the statement exactly could
still fail the hidden tests. Classify:
- "contradiction": a hidden test requires behavior that CONTRADICTS the statement's plain words.
- "unstated-requirement": a hidden test requires NEW behavior that neither the statement nor
  "preserve the pre-existing behavior of the provided input" implies.
- "ambiguous-spec": the statement admits 2+ reasonable expert interpretations and the tests
  accept only one, so a reasonable reading fails.
Otherwise the verdict is "ok". Rules:
- Requirements implied by preserving the provided input's existing public behavior are FAIR.
- Difficulty is NOT faultiness: a hard but well-specified task is "ok".
- If the statement accepts several answers ("print any", "in any order") or allows a numeric
  tolerance ("error at most 1e-6") and the hidden tests compare against one exact answer, that is
  "ambiguous-spec".
- A file marked cut or truncated has more tests than you see: judge what is shown, and do not
  call a missing test a defect.
- Hidden edge cases within the stated behavior (empty input, boundaries) are FAIR unless the
  statement's words point the other way.
- Be conservative: flag only defects you can pin to specific test lines and statement words.

=== task statement ===
${task.prompt}

${section("input file (solver sees)", task.modelFiles)}

${section("HIDDEN grader file", task.graderFiles)}

Output ONLY a JSON object, no prose, no code fences:
{"verdict":"ok"|"faulty","category":null|"contradiction"|"unstated-requirement"|"ambiguous-spec","reason":"<=2 sentences naming the specific test and statement words","evidence":"short quote from the hidden grader file"}`;
}

function runJudge(prompt, model) {
  return new Promise(resolve => {
    const { cmd, args } = claudeInvocation(["-p", "--output-format", "json", "--model", model]);
    const child = spawn(cmd, args, { windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.stdin.on("error", () => {});
    child.on("error", e => resolve({ error: `spawn failed: ${e.message}` }));
    child.on("close", code => {
      if (code !== 0) {
        const why = (err.trim() || out.trim()).slice(0, 400); // json-mode errors land on stdout
        return resolve({ error: `claude exited ${code}: ${why}` });
      }
      try {
        const envelope = JSON.parse(out);
        const m = String(envelope.result).match(/\{[\s\S]*\}/);
        if (!m) return resolve({ error: `no JSON in result: ${String(envelope.result).slice(0, 200)}` });
        const verdict = JSON.parse(m[0]);
        resolve({ verdict, costUsd: envelope.total_cost_usd || 0 });
      } catch (e) {
        resolve({ error: `unparsable output: ${e.message}` });
      }
    });
    child.stdin.end(prompt);
  });
}

// Same registry semantics as suitegen.record_faulty: first diagnosis of an id wins.
function recordFaulty(skillDir, entries) {
  const p = path.join(skillDir, "skill-building", "task-blocklist.json");
  const data = fs.existsSync(p)
    ? JSON.parse(fs.readFileSync(p, "utf-8"))
    : { benchmark: path.basename(skillDir), entries: [] };
  const known = new Set(data.entries.map(e => String(e.id)));
  const date = new Date().toISOString().slice(0, 10);
  const fresh = entries.filter(e => !known.has(String(e.id))).map(e => ({ ...e, date }));
  if (fresh.length) {
    data.entries = [...data.entries, ...fresh]
      .sort((a, b) => a.source.localeCompare(b.source) || String(a.id).localeCompare(String(b.id)));
    fs.writeFileSync(p, JSON.stringify(data, null, 1) + "\n");
  }
  return { added: fresh.length, path: p };
}

async function main() {
  const { suites, opts } = parseArgs(process.argv.slice(2));
  const byId = new Map();
  for (const dir of suites) {
    for (const t of loadTasks(dir)) if (!byId.has(t.id)) byId.set(t.id, t);
  }
  let tasks = [...byId.values()];
  if (opts.only) tasks = tasks.filter(t => opts.only.has(t.id));
  tasks = tasks.slice(0, opts.limit);
  const skillDirs = new Set(tasks.map(t => t.skillDir));
  if (skillDirs.size > 1) throw new Error(`suites span multiple skills: ${[...skillDirs].join(", ")}`);
  console.log(`auditing ${tasks.length} unique tasks (model ${opts.model}, concurrency ${opts.concurrency})`);

  const results = [];
  let totalCost = 0, errors = 0;
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const t = tasks[next++];
      const r = await runJudge(judgePrompt(t), opts.model);
      if (r.error) {
        errors++;
        console.log(`  id ${t.id} (${t.suite}/${t.tid}): ERROR ${r.error}`);
        continue;
      }
      totalCost += r.costUsd;
      const v = r.verdict;
      const tag = v.verdict === "ok" ? "ok" : `FAULTY ${v.category}`;
      console.log(`  id ${t.id} (${t.suite}/${t.tid}): ${tag}${v.verdict === "ok" ? "" : ` — ${v.reason}`}` +
                  (t.cut.length ? ` [judged on a part: ${t.cut.join("; ")}]` : ""));
      results.push({ task: t, verdict: v });
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));

  const flagged = results.filter(r => r.verdict.verdict === "faulty");
  const partial = results.filter(r => r.task.cut.length).length;
  console.log(`\n${results.length} judged (${partial} on shortened files), ${flagged.length} flagged, ${errors} errors, ` +
              `$${totalCost.toFixed(2)} total`);
  if (errors) process.exitCode = 1; // partial audit — rerun; the merge makes reruns cheap to reason about
  if (!flagged.length || opts.dryRun) {
    if (opts.dryRun && flagged.length) console.log("(dry run — nothing recorded)");
    return;
  }
  const [skillDir] = skillDirs;
  const { added, path: p } = recordFaulty(skillDir, flagged.map(({ task, verdict }) => ({
    id: task.id,
    source: "llm-audit",
    reason: `${verdict.category}: ${verdict.reason}`,
    evidence: verdict.evidence,
    detail: `model=${opts.model} suite=${task.suite} task=${task.tid}` +
      (task.cut.length ? `; judged on a part: ${task.cut.join("; ")}` : ""),
  })));
  console.log(`recorded ${added} new entries in ${p} — rebuild the suites to apply exclusions`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
