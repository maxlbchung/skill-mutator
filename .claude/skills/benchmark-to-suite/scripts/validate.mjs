// Validate built suites: the files through the harness's own loader, and the grader by running it.
//
//   node validate.mjs <suite-dir>... [--all | --tasks N] [--gold-dir DIR] [--static]
//
// Pass every suite of a skill at once (skills/<name>/eval/*). The grader checks run on 3 tasks per
// suite; --tasks N changes that, --all takes every task, --static skips them.
//
//   files      suite.md parses, the runner exists, declared inputs resolve, no input looks like an
//              answer key
//   overlap    no source instance (stable id in meta.json) and no identical task text in two splits;
//              the suites beside the given ones are compared too
//   hidden     every task has at least `min_hidden_tests` (suite.md frontmatter, default 5) tests the
//              agent cannot read; the count is meta.json `hidden_tests`, else counted in tests.json
//   record     suite content agrees with suite-manifest.json, holds nothing on task-blocklist.json
//   bad output a missing, empty, binary or directory deliverable gets a valid result: same test
//              names every time, score about 0; handing the inputs back does not solve the task
//   stable     grading one deliverable twice gives the same scores
//   exit 3     a missing or corrupt answer key makes the grader exit 3 and write no result
//   gold       the reference solution scores 1.0 on every test, when there is one in
//              skill-building/data/gold/<suite>/<task>/ (suitegen.write_gold) or <DIR>/<suite>/<task>/
//
// Exits non-zero on any failure; warnings do not fail.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");
const fromScripts = (f) => import(pathToFileURL(path.join(root, "scripts", "eval", f)).href);
const { loadSuite, isSuite } = await fromScripts("suite.js");
const { validateResultJson } = await fromScripts("runner.js");

const LEAKY = /^(tests?\.json|expected\.json|solution\.|answer[-_.]?key)/i;
const ID_FIELDS = ["source_id", "question_id", "row_index", "seed", "table", "id"]; // as audit-tasks.mjs
const MIN_HIDDEN = 5;
const MIN_VAL = 20;          // fewer val tasks than this cannot settle a KEEP/REJECT
const NEAR_ZERO = 0.05;      // the most a deliverable with no content may score
const ECHO_WARN = 0.25;      // handing the inputs back above this compresses the usable range
const INFRA_EXIT = 3;
const GRADER_TIMEOUT_MS = 15 * 60_000;

const opts = { tasks: 3, goldDir: null, static: false };
const dirs = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--all") opts.tasks = Infinity;
  else if (argv[i] === "--tasks") opts.tasks = Number(argv[++i]);
  else if (argv[i] === "--gold-dir") opts.goldDir = path.resolve(argv[++i]);
  else if (argv[i] === "--static") opts.static = true;
  else dirs.push(path.resolve(argv[i]));
}
if (!dirs.length || !(opts.tasks > 0)) {
  console.error("usage: node validate.mjs <suite-dir>... [--all | --tasks N] [--gold-dir DIR] [--static]");
  process.exit(1);
}

const readJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) : null);
const sha = (parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const inputPath = (s, t, rel) =>
  [path.join(s.dir, "fixtures", t.id, rel), path.join(s.dir, rel)].find((p) => fs.existsSync(p));

function load(dir) {
  const s = { ...loadSuite(dir), dir, fails: [], warns: [], notes: [] };
  s.name = s.suiteId ?? path.basename(dir);
  const min = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => /^suite\.md$/i.test(f)) ?? ""), "utf-8")
    .match(/^min_hidden_tests:\s*(\d+)\s*$/m);
  s.minHidden = min ? Number(min[1]) : MIN_HIDDEN;
  for (const t of s.tasks) {
    t.meta = readJson(path.join(dir, "fixtures", t.id, "meta.json"));
    const field = ID_FIELDS.find((k) => t.meta?.[k] !== undefined);
    t.source = field && String(t.meta[field]);
    // Text only up to whitespace and case, so a re-wrapped copy of a task is still that task.
    t.hash = sha([t.prompt, ...t.inputs.map((rel) => {
      const p = inputPath(s, t, rel);
      return p ? fs.readFileSync(p).toString("latin1").toLowerCase().replace(/\s+/g, " ").trim() : rel;
    })]);
  }
  return s;
}

function checkFiles(s) {
  if (!s.suiteId) s.fails.push("suite.md has no name");
  if (!s.split) s.fails.push("suite.md has no split");
  if (s.runner[1] && !fs.existsSync(path.join(s.dir, s.runner[1]))) s.fails.push(`runner script ${s.runner[1]} missing`);
  for (const t of s.tasks) {
    for (const rel of t.inputs) {
      if (!inputPath(s, t, rel)) s.fails.push(`${t.id}: input "${rel}" does not resolve`);
      if (LEAKY.test(rel)) s.fails.push(`${t.id}: input "${rel}" looks like an answer key — grader files must not be inputs`);
    }
    if (!t.required.length) s.fails.push(`${t.id}: no required deliverables`);
  }
}

function checkOverlap(s, others) {
  if (s.tasks.some((t) => !t.source)) s.warns.push(`tasks without a stable source id in meta.json (${ID_FIELDS.join(", ")}): overlap is checked by text only`);
  const seen = new Map();
  for (const t of s.tasks) {
    if (seen.has(t.hash)) s.fails.push(`${t.id}: same task as ${seen.get(t.hash)}`);
    seen.set(t.hash, t.id);
  }
  for (const o of others) {
    if (o.split === s.split) continue;
    const ids = new Set(o.tasks.map((t) => t.source).filter(Boolean));
    const hashes = new Set(o.tasks.map((t) => t.hash));
    const shared = s.tasks.filter((t) => ids.has(t.source) || hashes.has(t.hash));
    if (shared.length) s.fails.push(`split overlap: ${shared.length} task(s) also in ${o.name} — ${shared.slice(0, 5).map((t) => `${t.id} (${t.source ?? "same text"})`).join(", ")}`);
  }
}

// How many of a task's tests the agent cannot read off its own inputs; null when unknown.
function hiddenTests(s, t) {
  if (Number.isFinite(t.meta?.hidden_tests)) return t.meta.hidden_tests;
  const doc = readJson(path.join(s.dir, "fixtures", t.id, "tests.json"));
  const list = Array.isArray(doc) ? doc : doc?.tests;
  if (!Array.isArray(list)) return null;
  // Whole lines: a short input such as "10" is not a visible sample because the statement says 100.
  const lines = (x) => `\n${String(x).split("\n").map((l) => l.trim()).filter(Boolean).join("\n")}\n`;
  const visible = lines(t.inputs.map((rel) => inputPath(s, t, rel)).filter(Boolean)
    .map((p) => fs.readFileSync(p, "utf-8")).join("\n"));
  return list.filter((x) => typeof x?.input !== "string" || !visible.includes(lines(x.input))).length;
}

function checkHidden(s) {
  const counts = s.tasks.map((t) => [t.id, hiddenTests(s, t)]);
  const thin = counts.filter(([, n]) => n != null && n < s.minHidden);
  if (thin.length) s.fails.push(`fewer than ${s.minHidden} hidden tests: ${thin.map(([id, n]) => `${id} (${n})`).join(", ")}`);
  if (counts.some(([, n]) => n == null)) s.warns.push("number of hidden tests unknown — have the builder record `hidden_tests` in meta.json");
}

function checkRecord(s) {
  const sb = path.join(s.dir, "..", "..", "skill-building");
  const manifest = readJson(path.join(sb, "suite-manifest.json"));
  const recorded = manifest?.suites?.[path.basename(s.dir)];
  if (!recorded) s.warns.push("not recorded in skill-building/suite-manifest.json — it cannot be rebuilt from a clone");
  else if (recorded.length !== s.tasks.length) s.fails.push(`suite-manifest.json records ${recorded.length} tasks, the suite has ${s.tasks.length} — rebuild`);
  else {
    const ids = recorded.map((e) => String(typeof e === "object" ? e.id : e));
    // Some builders key the manifest by another field than meta.json: only then skip the comparison.
    const same = s.tasks.filter((t, i) => t.source === ids[i]).length;
    if (same && same < ids.length) s.fails.push(`${ids.length - same} task(s) differ from suite-manifest.json — rebuild`);
  }
  const blocked = new Set((readJson(path.join(sb, "task-blocklist.json"))?.entries ?? []).map((e) => String(e.id)));
  const bad = s.tasks.filter((t) => blocked.has(t.source));
  if (bad.length) s.fails.push(`on task-blocklist.json: ${bad.map((t) => `${t.id} (${t.source})`).join(", ")} — re-deal`);
  if (s.split === "val" && s.tasks.length < MIN_VAL) s.warns.push(`only ${s.tasks.length} val tasks: too few to tell a real gain from noise (want ${MIN_VAL}+)`);
}

// ─── running the grader ─────────────────────────────────────────────────────────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "validate-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
let serial = 0;

// Grade `files` ({relative path: Buffer, or null for a directory}; files itself null = no output/)
// as the harness does. Returns { code, tests: {name: score} | null, mean, why }.
async function grade(s, t, files, evalDir = s.dir) {
  const cell = path.join(tmp, String(++serial));
  const result = path.join(cell, "result.json");
  const cwd = path.join(cell, "work");
  fs.mkdirSync(cwd, { recursive: true });
  for (const rel of t.inputs) {
    const p = inputPath(s, t, rel);
    if (!p) continue;
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.copyFileSync(p, path.join(cwd, rel));
  }
  for (const [rel, body] of Object.entries(files ?? {})) {
    const p = path.join(cwd, "output", rel);
    fs.mkdirSync(body === null ? p : path.dirname(p), { recursive: true });
    if (body !== null) fs.writeFileSync(p, body);
  }
  const { code, err } = await new Promise((resolve) => {
    const child = spawn(s.runner[0], [...s.runner.slice(1), t.id, cwd, result],
      { cwd: evalDir, windowsHide: true, timeout: GRADER_TIMEOUT_MS, stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    let err = "";
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", (e) => resolve({ code: null, err: e.message }));
    child.on("close", (code) => resolve({ code, err }));
  });
  const out = { code, tests: null, mean: null, why: `exit ${code}: ${err.trim().split("\n").pop().slice(0, 200)}` };
  if (fs.existsSync(result)) {
    try {
      const tests = validateResultJson(fs.readFileSync(result, "utf-8"));
      out.tests = Object.fromEntries(tests.map((x) => [x.name, x.score]));
      out.mean = tests.reduce((a, x) => a + x.score, 0) / tests.length;
    } catch (e) {
      out.why = e.message;
    }
  }
  fs.rmSync(cell, { recursive: true, force: true });
  return out;
}

const all = (t, body) => Object.fromEntries(t.required.map((r) => [r.replace(/^output[\\/]/, ""), body]));
const isSolved = (r) => r.mean === 1 || r.tests?.solved === 1;
const show = (r) => Object.entries(r.tests).map(([k, v]) => `${k}=${v}`).slice(0, 6).join(" ");

function goldFiles(s, t) {
  const base = opts.goldDir ?? path.join(s.dir, "..", "..", "skill-building", "data", "gold");
  const dir = path.join(base, path.basename(s.dir), t.id);
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile())
    .map((f) => [f, fs.readFileSync(path.join(dir, f))]));
}

async function checkGrader(s, t) {
  const fail = (m) => s.fails.push(`${t.id}: ${m}`);
  const probes = {
    "no deliverable": null,
    "empty deliverable": all(t, Buffer.alloc(0)),
    "binary junk": all(t, Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x81, 0x0a, 0x00, 0xc3])),
    "directory as deliverable": all(t, null),
  };
  const echoes = {};
  for (const rel of t.inputs) {
    const p = inputPath(s, t, rel);
    if (p) echoes[`input ${rel} handed back`] = all(t, fs.readFileSync(p));
  }
  let names = null;
  for (const [what, files] of [...Object.entries(probes), ...Object.entries(echoes)]) {
    const r = await grade(s, t, files);
    if (!r.tests) { fail(`${what}: no valid result (${r.why}) — a bad deliverable must score 0`); continue; }
    const key = Object.keys(r.tests).join(", ");
    names ??= key;
    if (key !== names) fail(`${what}: test names change with the output (${key} vs ${names})`);
    if (isSolved(r)) fail(`${what} is graded as solved (${show(r)})`);
    else if (what in probes && r.mean > NEAR_ZERO) fail(`${what} scores ${r.mean.toFixed(2)} (${show(r)})`);
    else if (r.mean > ECHO_WARN) s.warns.push(`${t.id}: ${what} already scores ${r.mean.toFixed(2)}`);
  }

  const gold = goldFiles(s, t);
  const best = gold ?? Object.values(echoes)[0] ?? all(t, Buffer.from("1\n"));
  const [a, b] = [await grade(s, t, best), await grade(s, t, best)];
  if (JSON.stringify(a.tests) !== JSON.stringify(b.tests)) {
    fail(`grading the same deliverable twice differs: ${a.tests ? show(a) : a.why} vs ${b.tests ? show(b) : b.why}`);
  }
  if (gold) {
    s.golds = (s.golds ?? 0) + 1;
    if (!a.tests || a.mean < 1) fail(`the reference solution scores ${a.tests ? show(a) : `nothing (${a.why})`}`);
  }

  // The answer key: everything in the fixture the agent is not given (all of it, when the grader
  // derives the answer from the inputs).
  const fdir = path.join(s.dir, "fixtures", t.id);
  if (!fs.existsSync(fdir)) return;
  const files = fs.readdirSync(fdir, { recursive: true }).filter((f) => fs.statSync(path.join(fdir, f)).isFile());
  const inputs = new Set(t.inputs.map((x) => path.normalize(x)));
  const own = files.filter((f) => !inputs.has(f));
  const key = own.some((f) => f !== "meta.json") ? own : files;
  for (const how of ["missing", "corrupt"]) {
    const copy = path.join(tmp, String(++serial));
    fs.cpSync(s.dir, copy, { recursive: true, filter: (src) => path.dirname(src) !== path.join(s.dir, "fixtures") || src === fdir });
    for (const f of key) {
      const p = path.join(copy, "fixtures", t.id, f);
      if (how === "missing") fs.rmSync(p);
      else fs.writeFileSync(p, Buffer.from([0x7b, 0xff, 0x28, 0x00, 0x22]));
    }
    const r = await grade(s, t, best, copy);
    if (r.tests) fail(`answer key ${how}: still graded (${show(r)}) — must exit ${INFRA_EXIT} without a result`);
    else if (r.code !== INFRA_EXIT) fail(`answer key ${how}: ${r.why} — must exit ${INFRA_EXIT}`);
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

// ─── main ───────────────────────────────────────────────────────────────────────────────────────

let failed = false;
const suites = [];
for (const dir of dirs) {
  try {
    suites.push(load(dir));
  } catch (e) {
    failed = true;
    console.error(`✗ ${dir}: ${e.message}`);
  }
}
const known = new Map(suites.map((s) => [s.dir, s]));
for (const parent of new Set(suites.map((s) => path.dirname(s.dir)))) {
  for (const f of fs.readdirSync(parent)) {
    const dir = path.join(parent, f);
    if (known.has(dir) || !fs.statSync(dir).isDirectory() || !isSuite(dir)) continue;
    try { known.set(dir, load(dir)); } catch { /* reported when it is validated itself */ }
  }
}

for (const s of suites) {
  checkFiles(s);
  checkOverlap(s, [...known.values()].filter((o) => o !== s && path.dirname(o.dir) === path.dirname(s.dir)));
  checkHidden(s);
  checkRecord(s);
  const n = Math.min(opts.tasks, s.tasks.length);
  const sample = opts.static ? [] : Array.from({ length: n }, (_, i) =>
    s.tasks[n === 1 ? 0 : Math.round((i * (s.tasks.length - 1)) / (n - 1))]);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, os.availableParallelism()) }, async () => {
    while (next < sample.length) await checkGrader(s, sample[next++]);
  }));
  const ran = opts.static ? "grader not run" : `grader run on ${sample.length}, ${s.golds ?? 0} with a reference solution`;
  const head = `${s.name} (${s.split}) — ${s.tasks.length} tasks; ${ran}`;
  if (s.fails.length) {
    failed = true;
    console.error(`✗ ${head}`);
    for (const p of s.fails) console.error(`    ${p}`);
  } else console.log(`✓ ${head}`);
  for (const w of s.warns) console.log(`    warning: ${w}`);
}
process.exit(failed ? 1 : 0);
