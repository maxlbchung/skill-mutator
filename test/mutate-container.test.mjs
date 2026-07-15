// The mutate container (containment, design §7): staging is HOST-SIDE and everything the bin is
// handed lives inside ONE per-mutate container — skill/ (the only writable tree, what commits),
// read-only copies of merge parents (refs/) and solve transcripts (solve/), the ambient evidence/
// history/ tasks/ material (opts.staged), the briefing and the critic feedback. Guards the allowlist
// property (no path outside the container ever reaches the bin), the read-only marks (a weak mutator's
// misdirected write must fail loudly), the staged-path guard (nothing escapes into skill/ or the
// genome), re-staging over a previous read-only container, and the failure contract. Stub launcher —
// no claude, no spend.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mutate, solveStageName } from "../scripts/mutate.js";
import { assembleStagedFiles } from "../scripts/loop.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mutate-container-"));

function makeSkill(root, name, files = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), files["SKILL.md"] ?? `# ${name}\n`);
  for (const [f, body] of Object.entries(files)) {
    if (f !== "SKILL.md") fs.writeFileSync(path.join(dir, f), body);
  }
  return dir;
}

// Launcher stub: records the invocation, optionally acts on the staged container (simulating the
// agent), and returns the {summary,reasoning} stdout contract.
function stubLauncher(record, { code = 0, stdout = '{"summary":"s","reasoning":"r"}\n', act = null } = {}) {
  return {
    mode: "stub",
    async run(cmd, args, opts) {
      Object.assign(record, { cmd, args, opts });
      if (act) act(args, opts);
      return { code, stdout, stderr: "", timedOut: false };
    },
  };
}

const writable = (f) => (fs.statSync(f).mode & 0o200) !== 0;

test("stages the full container; the bin is handed ONLY in-container paths", async () => {
  const root = tmp();
  const base = makeSkill(root, "base", { "rules.json": "[]\n" });
  const parent2 = makeSkill(root, "parent2", { "guide.md": "P2 GUIDE\n" });
  const transcript = path.join(root, "stream.jsonl");
  fs.writeFileSync(transcript, '{"type":"result"}\n');
  const historyFile = path.join(root, "briefing-src.md");
  fs.writeFileSync(historyFile, "BRIEFING BODY");
  const container = path.join(root, "round-1");

  const rec = {};
  const m = await mutate(base, container, {
    historyFile,
    launcher: stubLauncher(rec),
    refs: [parent2],
    solveTranscripts: [{ task: "t1", transcript_path: transcript }, { task: "t2", transcript_path: null }],
    feedback: "FIX THE ORPHAN",
  });

  // layout
  assert.equal(fs.readFileSync(path.join(container, "skill", "SKILL.md"), "utf-8"), "# base\n");
  assert.ok(fs.existsSync(path.join(container, "skill", "rules.json")));
  assert.equal(fs.readFileSync(path.join(container, "refs", "parent-2", "guide.md"), "utf-8"), "P2 GUIDE\n");
  assert.ok(fs.existsSync(path.join(container, "solve", solveStageName("t1"))));
  assert.ok(!fs.existsSync(path.join(container, "solve", solveStageName("t2"))), "null transcript_path is not staged");
  assert.equal(fs.readFileSync(path.join(container, "briefing.md"), "utf-8"), "BRIEFING BODY");
  assert.equal(fs.readFileSync(path.join(container, "feedback.md"), "utf-8"), "FIX THE ORPHAN");

  // invocation: no --in (pre-staged), every path argument inside the container, cwd = the container
  assert.ok(!rec.args.includes("--in"), "the pre-staged contract has no --in");
  const flagVal = (f) => rec.args[rec.args.indexOf(f) + 1];
  assert.equal(flagVal("--out"), path.join(container, "skill"));
  assert.equal(flagVal("--history"), path.join(container, "briefing.md"));
  assert.equal(flagVal("--log"), path.join(container, "mutate.log"));
  assert.equal(flagVal("--ref"), path.join(container, "refs", "parent-2"));
  assert.equal(flagVal("--feedback"), path.join(container, "feedback.md"));
  const pathArgs = rec.args.filter((a) => path.isAbsolute(a));
  assert.ok(pathArgs.length >= 5 && pathArgs.every((a) => a.startsWith(container)), "no path outside the container reaches the bin");
  assert.equal(rec.opts.cwd, container, "the container is the launcher cwd (= the sandbox bind)");
  assert.equal(rec.opts.heartbeatFile, path.join(container, "mutate.log"));

  // result contract + fallback transcript (the stub streamed nothing)
  assert.deepEqual({ ok: m.ok, dir: m.dir, summary: m.summary, reasoning: m.reasoning }, { ok: true, dir: path.join(container, "skill"), summary: "s", reasoning: "r" });
  assert.match(fs.readFileSync(path.join(container, "mutate.log"), "utf-8"), /=== STDOUT ===/);
});

test("staged copies are read-only (a misdirected write fails); the skill stays writable", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const parent2 = makeSkill(root, "parent2");
  const transcript = path.join(root, "stream.jsonl");
  fs.writeFileSync(transcript, "x\n");
  const historyFile = path.join(root, "b.md");
  fs.writeFileSync(historyFile, "B");
  const container = path.join(root, "round-1");

  await mutate(base, container, {
    historyFile,
    launcher: stubLauncher({}),
    refs: [parent2],
    solveTranscripts: [{ task: "t1", transcript_path: transcript }],
    feedback: "fb",
  });

  for (const f of [
    path.join(container, "refs", "parent-2", "SKILL.md"),
    path.join(container, "solve", solveStageName("t1")),
    path.join(container, "briefing.md"),
    path.join(container, "feedback.md"),
  ]) {
    assert.ok(!writable(f), `${path.relative(container, f)} is read-only`);
    assert.throws(() => fs.writeFileSync(f, "scribble"), `writing ${path.relative(container, f)} fails loudly`);
  }
  assert.ok(writable(path.join(container, "skill", "SKILL.md")), "the skill tree stays writable");
  // and the ORIGINALS were never touched — staging copies, never hands out the real dirs
  assert.ok(writable(path.join(parent2, "SKILL.md")), "the genome-store original keeps its permissions");
  assert.ok(writable(transcript), "the data/solve original keeps its permissions");
});

test("re-staging over a previous read-only container works (fresh round, same path)", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const historyFile = path.join(root, "b.md");
  fs.writeFileSync(historyFile, "FIRST");
  const container = path.join(root, "round-1");

  await mutate(base, container, { historyFile, launcher: stubLauncher({}), feedback: "fb" });
  fs.writeFileSync(historyFile, "SECOND");
  const m = await mutate(base, container, { historyFile, launcher: stubLauncher({}) });

  assert.ok(m.ok);
  assert.equal(fs.readFileSync(path.join(container, "briefing.md"), "utf-8"), "SECOND");
  assert.ok(!fs.existsSync(path.join(container, "feedback.md")), "no stale feedback survives the re-stage");
});

test("a bin that deletes SKILL.md → ok:false, reason points at <container>/mutate.log", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const container = path.join(root, "round-2");
  const m = await mutate(base, container, {
    launcher: stubLauncher({}, { act: () => fs.rmSync(path.join(container, "skill", "SKILL.md")) }),
  });
  assert.equal(m.ok, false);
  assert.match(m.reason, /wrote no SKILL\.md/);
  assert.match(m.reason, /\[see round-2\/mutate\.log\]/);
});

test("solveStageName: filesystem-safe, deterministic, shared with the briefing renderer", () => {
  assert.equal(solveStageName("t1"), "task-t1.jsonl");
  assert.equal(solveStageName("a/b c:d"), "task-a_b_c_d.jsonl");
});

// ---- opts.staged: the ambient evidence/history/tasks material ---------------

test("staged specs land at their container-relative paths, read-only and sibling to skill/", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const container = path.join(root, "round-1");

  await mutate(base, container, {
    launcher: stubLauncher({}),
    staged: [
      { rel: "tasks/t1.md", content: "solve t1" },
      { rel: "evidence/current/t1-rep0.md", content: "ROLLOUT" },
      { rel: "evidence/attempts/round-0/t1-rep0.md", content: "PAST ROLLOUT" },
      { rel: "history/ledger.md", content: "# log" },
      { rel: "history/round-1.diff", content: "@@ -1 +1 @@" },
    ],
  });

  const at = (rel) => path.join(container, ...rel.split("/"));
  for (const rel of ["tasks/t1.md", "evidence/current/t1-rep0.md", "evidence/attempts/round-0/t1-rep0.md", "history/ledger.md", "history/round-1.diff"]) {
    assert.ok(fs.existsSync(at(rel)), `${rel} staged`);
    assert.ok(!writable(at(rel)), `${rel} is read-only`);
    assert.throws(() => fs.writeFileSync(at(rel), "scribble"), `writing ${rel} fails loudly`);
    // never inside the writable skill/ tree
    assert.ok(!fs.existsSync(path.join(container, "skill", ...rel.split("/"))), `${rel} is NOT inside skill/`);
  }
  assert.equal(fs.readFileSync(at("tasks/t1.md"), "utf-8"), "solve t1");
  // the staged roots are siblings of skill/, not children of it
  for (const rootName of ["tasks", "evidence", "history"]) assert.ok(fs.existsSync(path.join(container, rootName)));
});

test("staged rels that are absolute, escape with .., or target skill/ are dropped (never land in the genome)", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const container = path.join(root, "round-1");

  await mutate(base, container, {
    launcher: stubLauncher({}),
    staged: [
      { rel: path.join(root, "escape.md"), content: "ABS" },            // absolute
      { rel: "../escape.md", content: "PARENT" },                        // escapes the container
      { rel: "evidence/../../escape.md", content: "MIDDLE" },            // ".." mid-path
      { rel: "skill/SNEAK.md", content: "GENOME" },                      // targets the writable genome
      { rel: "skill", content: "GENOME2" },                              // the skill root itself
      { rel: "tasks/ok.md", content: "KEPT" },                           // the one legal spec
    ],
  });

  assert.ok(!fs.existsSync(path.join(root, "escape.md")), "absolute rel not written");
  assert.ok(!fs.existsSync(path.join(path.dirname(container), "escape.md")), "parent-escaping rel not written");
  assert.ok(!fs.existsSync(path.join(container, "skill", "SNEAK.md")), "skill/-targeted rel never lands in the genome");
  assert.equal(fs.readFileSync(path.join(container, "skill", "SKILL.md"), "utf-8"), "# base\n", "the skill genome is untouched by staging");
  assert.equal(fs.readFileSync(path.join(container, "tasks", "ok.md"), "utf-8"), "KEPT", "the legal spec still stages");
});

test("omitting staged stages no evidence/history/tasks dirs (back-compat)", async () => {
  const root = tmp();
  const base = makeSkill(root, "base");
  const container = path.join(root, "round-1");
  await mutate(base, container, { launcher: stubLauncher({}) });
  for (const d of ["evidence", "history", "tasks"]) {
    assert.ok(!fs.existsSync(path.join(container, d)), `${d}/ is absent when staged is omitted`);
  }
});

// A minimal in-memory db exposing only what assembleStagedFiles reads — the loop-side rules
// (task statements, per-model evidence naming, ledger) without a full run.
function fakeDb({ attempts = [], excerpts = {}, evals = [] } = {}) {
  return {
    attemptsFor: () => attempts,
    excerptsFor: (evalId) => excerpts[evalId] ?? [],
    evaluationFor: ({ genomeHash, model }) => evals.find((e) => e.genome_hash === genomeHash && e.model === model) ?? null,
  };
}

test("assembleStagedFiles → mutate stages tasks/ and history/ledger.md into the container", async () => {
  const db = fakeDb({
    attempts: [{ round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, accepted: 1, summary: "seed", note: null }],
    excerpts: { 7: [{ task: "t1", replicate: 0, excerpt: "ROLLOUT ONE" }] },
  });
  const suite = { suiteId: "train", split: "train", tasks: [{ id: "t1", prompt: "solve t1" }] };
  const basis = { byModel: { "model-x": { evalId: 7 } } };
  const staged = assembleStagedFiles({ db, suite, runId: "r", basis, models: ["model-x"], replicates: 1 });

  // single-model → flat evidence name; ledger + task statement present
  assert.ok(staged.some((s) => s.rel === "tasks/t1.md" && s.content === "solve t1"));
  assert.ok(staged.some((s) => s.rel === "evidence/current/t1-rep0.md" && s.content === "ROLLOUT ONE"));
  assert.ok(staged.some((s) => s.rel === "history/ledger.md"));

  const root = tmp();
  const base = makeSkill(root, "base");
  const container = path.join(root, "round-0");
  await mutate(base, container, { launcher: stubLauncher({}), staged });
  assert.equal(fs.readFileSync(path.join(container, "tasks", "t1.md"), "utf-8"), "solve t1");
  assert.ok(fs.existsSync(path.join(container, "history", "ledger.md")));
  assert.equal(fs.readFileSync(path.join(container, "evidence", "current", "t1-rep0.md"), "utf-8"), "ROLLOUT ONE");
});

test("assembleStagedFiles: multi-model evidence gets a <model>/ subdir; attempts keyed by trained eval", () => {
  const db = fakeDb({
    attempts: [
      { round: 0, sequence: 0, candidate_hash: "seed", parent_hash: null, note: null },
      { round: 1, sequence: 0, candidate_hash: "cand", parent_hash: "seed", note: null },
      { round: 2, sequence: 0, candidate_hash: null, parent_hash: "seed", note: "mutating" }, // placeholder → skipped
    ],
    excerpts: {
      11: [{ task: "t1", replicate: 0, excerpt: "SEED A" }],
      12: [{ task: "t1", replicate: 0, excerpt: "SEED B" }],
    },
    evals: [
      { id: 11, genome_hash: "seed", model: "a" },
      { id: 12, genome_hash: "seed", model: "b" },
      // "cand" has NO train eval → no attempts dir for round-1
    ],
  });
  const suite = { suiteId: "train", split: "train", tasks: [] };
  const basis = { byModel: {} }; // no current evidence for this check
  const staged = assembleStagedFiles({ db, suite, runId: "r", basis, models: ["a", "b"], replicates: 1 });

  assert.ok(staged.some((s) => s.rel === "evidence/attempts/round-0/a/t1-rep0.md" && s.content === "SEED A"));
  assert.ok(staged.some((s) => s.rel === "evidence/attempts/round-0/b/t1-rep0.md" && s.content === "SEED B"));
  assert.ok(!staged.some((s) => s.rel.startsWith("evidence/attempts/round-1/")), "an untrained attempt has no directory");
  assert.ok(!staged.some((s) => s.rel.startsWith("evidence/attempts/round-2/")), "the 'mutating' placeholder is skipped");
});
