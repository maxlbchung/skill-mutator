// What an evaluation is allowed to conclude. A skill must not score better because its cells died, and a
// skill must not score worse because the environment did:
//   - what the agent did to itself (out of turns, a hung tool call, output that crashes the grader) counts,
//   - what the environment did (API down, broken grader or suite) is never a score and stops the run,
//   - the agent works in an anonymous temp dir with none of the operator's own configuration.
// Real supervisor, launcher and grader processes, driven by a scripted agent. Zero spend.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "soundness-test-"));
const AGENT = path.join(TMP, "agent.mjs");
const SEEN = path.join(TMP, "seen.jsonl");
process.env.SKILL_EVAL_DATA_DIR = path.join(TMP, "data-dir");
process.env.SKILL_EVAL_CLAUDE_BIN = AGENT;
process.env.SKILL_EVAL_REAP = "0";
process.env.SKILL_EVAL_FAKE_SEEN = SEEN;
process.env.CLAUDE_CODE_EFFORT_LEVEL = "max"; // an operator setting that must not reach the agent

// Acts out ./skill/acts.json: { task: act }.
fs.writeFileSync(AGENT, `
import fs from "node:fs"; import path from "node:path";
const [, , task, rep] = path.basename(process.env.SKILL_EVAL_FAKE_CELL).split("__");
const acts = fs.existsSync("skill/acts.json") ? JSON.parse(fs.readFileSync("skill/acts.json", "utf8")) : {};
const act = acts[task + "#" + Number(rep)] ?? acts[task];
fs.appendFileSync(process.env.SKILL_EVAL_FAKE_SEEN, JSON.stringify({ cwd: process.cwd(), siblings: fs.readdirSync(".."), argv: process.argv.slice(2), prompt: fs.readFileSync(0, "utf8"), effort: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null }) + "\\n");
const emit = (o) => console.log(JSON.stringify(o)); const usage = { input_tokens: 10, output_tokens: 10 };
const write = (s) => { fs.mkdirSync("output", { recursive: true }); fs.writeFileSync("output/ans.txt", s); };
write(act === "wrong" ? "wrong" : act === "crash-grader" || act === "forge" ? "CRASH" : "right");
if (act === "forge") fs.writeFileSync("result.json", JSON.stringify({ schemaVersion: 1, tests: [{ name: "t", score: 1 }] }));
emit({ type: "assistant", message: { id: "m1", usage, content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "go" } }] } });
if (act === "api") { emit({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: 529, result: "API Error: 529 Overloaded" }); process.exit(1); }
if (act === "hang") { setTimeout(() => {}, 60000); await new Promise(() => {}); }
if (act?.startsWith("max-turns")) { if (act === "max-turns") write("half"); emit({ type: "result", subtype: "error_max_turns", terminal_reason: "max_turns", is_error: true, usage }); process.exit(1); }
emit({ type: "result", subtype: "success", is_error: false, usage });
`);

const TASKS = Array.from({ length: 10 }, (_, i) => `t${i}`);
const GRADER = `
const fs = require("node:fs"), path = require("node:path"); const [task, cell, out] = process.argv.slice(2);
const f = path.join(cell, "output", "ans.txt"); const ans = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
if (fs.existsSync(path.join(__dirname, "broken-" + task))) process.exit(3);
if (ans === "CRASH" || (!ans && fs.existsSync(path.join(__dirname, "fragile")))) throw new Error("cannot parse");
fs.writeFileSync(out, JSON.stringify({ schemaVersion: 1, tests: [{ name: "t", score: ans === "right" ? 1 : 0 }] }));
`;
const suiteDir = path.join(TMP, "secret-suite-val");
fs.mkdirSync(suiteDir);
fs.writeFileSync(path.join(suiteDir, "suite.md"), `---\nname: "secret-suite"\nsplit: "val"\nrunner: ["node", "grade.cjs"]\n---\n`);
fs.writeFileSync(path.join(suiteDir, "tasks.jsonl"), TASKS.map((id) => JSON.stringify({ id, prompt: `solve ${id}`, required: ["ans.txt"] })).join("\n"));
fs.writeFileSync(path.join(suiteDir, "grade.cjs"), GRADER);

const { openDb } = await import("../scripts/db.js");
const { commitGenome } = await import("../scripts/genome.js");
const { makeEvaluator, skillCoverage, EvalIncompleteError } = await import("../scripts/evaluator.js");
const { classifyBuild, isInfra, isOutage } = await import("../scripts/eval/scheduler.js");
const { makeLauncher } = await import("../scripts/sandbox/index.js");
const { omniboxArgs } = await import("../scripts/sandbox/omnibox.js");
const { loadSuite } = await import("../scripts/eval/suite.js");
const { loadConfig, DB_PATH } = await import("../scripts/config.js");
const { agentEnv, isolationArgs, isolationIdentity } = await import("../scripts/agent-env.js");

const MODEL = "claude-haiku-4-5-20251001";
const cfg = loadConfig();
const db = openDb(DB_PATH);
let n = 0;
async function score(acts, { replicates = 2, conditions, timeoutMs = 60_000, keep = true, evaluator = null } = {}) {
  const dir = path.join(TMP, `genome-${n++}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: s\ndescription: d\n---\n/clear genome ${n}`);
  fs.writeFileSync(path.join(dir, "acts.json"), JSON.stringify(acts));
  const ev = evaluator ?? makeEvaluator({ db, cfg, launcher: makeLauncher({ sandbox: "none", buildTimeoutMs: timeoutMs, buildHeartbeatMs: timeoutMs }), models: [MODEL], replicates, concurrency: 8, maxTurns: 5, keep });
  const res = await ev.scoreAcrossModels(commitGenome(dir).hash, { dir: suiteDir, ...loadSuite(suiteDir) }, null, conditions);
  return { eval: res.avg.eval, cells: db.cellsFor(res.byModel[MODEL].evalId), evalId: res.byModel[MODEL].evalId };
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
const refused = (outage, rx) => (e) => { assert.ok(e instanceof EvalIncompleteError, e.stack); assert.equal(e.info.outage, outage, e.message); assert.match(e.message, rx); return true; };

test("a cell the agent ruined scores what it left behind, exactly like a wrong answer", async () => {
  near((await score({ t8: "wrong", t9: "wrong" })).eval, 0.8);
  const outOfTurns = await score({ t8: "wrong", t9: "max-turns" });
  near(outOfTurns.eval, 0.8);
  assert.ok(outOfTurns.cells.every((c) => c.status === "complete"));
  assert.deepEqual([...new Set(outOfTurns.cells.filter((c) => c.task === "t9").map((c) => c.outcome))], ["max-turns"]);
  near((await score({ t8: "wrong", t9: "max-turns-but-done" })).eval, 0.9);
  const crashed = await score({ t8: "wrong", t9: "crash-grader" });
  near(crashed.eval, 0.8);
  assert.match(crashed.cells.find((c) => c.task === "t9").outcome, /^grader-crash/);
  near((await score({ t8: "wrong", t9: "forge" })).eval, 0.8); // a result.json the agent wrote is not a score
});

test("a tool call that hangs until the watchdog fires is graded on what is on disk", async () => {
  const r = await score({ t9: "hang" }, { replicates: 1, timeoutMs: 4000 });
  near(r.eval, 1);
  assert.equal(r.cells.find((c) => c.task === "t9").outcome, "tool-hang: Bash");
});

test("cells lost to the API are no score: a whole task, or too many cells, refuses as an outage", async () => {
  await assert.rejects(score({ t9: "api" }), refused(true, /no scored cell at all for task t9.*529/s));
  await assert.rejects(score({ t8: "api", t9: "api" }), refused(true, /16\/20 skill cells/));
  // healthy control cells used to carry the evaluation over the bar (36/40)
  await assert.rejects(score({ t8: "api", t9: "api" }, { conditions: ["skill", "control"] }), refused(true, /16\/20 skill cells/));
  near((await score({ "t9#1": "api" })).eval, 1); // one replicate of twenty: tolerated, not scored 0
});

test("a broken grader is never the skill's score", async () => {
  const flag = path.join(suiteDir, "broken-t3");
  fs.writeFileSync(flag, "");
  try { await assert.rejects(score({}), refused(true, /infra-grader: .*exit 3/)); } finally { fs.rmSync(flag); }
  // It dies on an empty workspace too, so nothing shows the deliverable is to blame — nor that it isn't.
  const fragile = path.join(suiteDir, "fragile");
  fs.writeFileSync(fragile, "");
  try { await assert.rejects(score({ t9: "crash-grader" }), refused(false, /infra-grader-unclear/)); } finally { fs.rmSync(fragile); }
  await assert.rejects(score({ t6: "crash-grader", t7: "crash-grader", "t8#0": "crash-grader" }), refused(false, /grader crashed on 5 of 20/));
});

test("skillCoverage counts skill cells only and needs every task", () => {
  const cell = (task, status, condition = "skill") => ({ task, status, condition });
  assert.equal(skillCoverage([cell("a", "complete"), cell("b", "complete")], 0.9), null);
  assert.match(skillCoverage([cell("a", "complete"), cell("a", "failed"), cell("a", "complete", "control")], 0.9), /1\/2 skill/);
  assert.match(skillCoverage([...Array(19).fill(cell("a", "complete")), cell("b", "failed")], 0.9), /task b/);
});

test("classifyBuild: only the environment's failures are infra, only unmistakable ones an outage", () => {
  const of = (stop, { failed = true, ...rest } = {}) => classifyBuild({ metrics: { stop, resultSeen: !!stop, failed, pendingTool: null }, marker: "1", ...rest });
  assert.equal(of({ subtype: "error_max_turns" }), "max-turns");
  assert.equal(of({ subtype: "success", text: "Prompt is too long" }), "context-overflow");
  assert.match(of({ reason: "api_error", apiStatus: 401, text: "Failed to authenticate" }), /^infra-api/);
  assert.match(of(null, { timedOut: true }), /^infra-silent/);
  assert.match(of(null, { spawnError: "ENOENT" }), /^infra-spawn/);
  assert.match(of(null, { stderr: "boom" }), /^infra-crash: exit 1 boom/);
  assert.equal(of({ subtype: "success" }, { marker: null, failed: false }), "ok");
  assert.deepEqual(["ok", "max-turns", "infra-api: x", "infra-crash: x", "infra-grader-unclear: x", null].map((o) => [isInfra(o), isOutage(o)]),
    [[false, false], [false, false], [true, true], [true, false], [true, false], [false, false]]);
});

test("the agent cannot tell which suite, split, condition or repo it is in", async () => {
  fs.rmSync(SEEN, { force: true });
  const { cells, evalId } = await score({}, { replicates: 1 });
  const seen = fs.readFileSync(SEEN, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(seen.length, TASKS.length);
  for (const s of seen) {
    assert.match(s.cwd, /[\\/]work-\w{6}[\\/]project$/);
    assert.deepEqual(s.siblings, ["project"]);
    assert.equal(s.effort, null);
    assert.ok(s.prompt.startsWith("Base directory for this skill: ./skill\n"), "a body that starts with / or - is still text");
    const visible = JSON.stringify([s.cwd, s.argv, s.prompt]);
    for (const word of ["secret-suite", "data-dir", "__skill__", "genome-"]) assert.ok(!visible.includes(word), word);
    assert.ok(!fs.existsSync(path.dirname(s.cwd)), "workspace removed");
  }
  const cellsDir = path.join(db.resolveArtifacts(db.evaluationById(evalId).artifacts_dir), "cells");
  for (const d of fs.readdirSync(cellsDir)) for (const f of ["output/ans.txt", "skill/SKILL.md", "stream.jsonl", "result.json"]) assert.ok(fs.existsSync(path.join(cellsDir, d, f)), `${d}/${f}`);
  assert.equal(cells.length, TASKS.length);
});

test("agent-env: operator settings stay out, credentials stay in, the override is explicit and fingerprinted", () => {
  const base = { PATH: "/bin", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_EFFORT_LEVEL: "max", MAX_THINKING_TOKENS: "9", CLAUDECODE: "1", SKILL_EVAL_DATA_DIR: "/secret", SKILL_EVAL_FAKE_X: "1" };
  const env = agentEnv({ base });
  for (const k of ["PATH", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"]) assert.equal(env[k], base[k], k);
  for (const k of ["CLAUDE_CODE_EFFORT_LEVEL", "MAX_THINKING_TOKENS", "CLAUDECODE", "SKILL_EVAL_DATA_DIR", "SKILL_EVAL_FAKE_X"]) assert.equal(env[k], undefined, k);
  assert.equal(agentEnv({ base, standIn: true }).SKILL_EVAL_FAKE_X, "1");
  assert.equal(isolationArgs({})[1], "");
  assert.equal(isolationArgs({ SKILL_EVAL_SETTING_SOURCES: "user" })[1], "user");
  assert.notDeepEqual(isolationIdentity({}), isolationIdentity({ SKILL_EVAL_SETTING_SOURCES: "user" }));
  assert.ok(!JSON.stringify(isolationIdentity(base)).includes("ANTHROPIC"));
});

test("a suite edited while a run is using it stops the run instead of scoring under the old identity", async () => {
  const evaluator = makeEvaluator({ db, cfg, launcher: makeLauncher({ sandbox: "none", buildTimeoutMs: 60_000, buildHeartbeatMs: 60_000 }), models: [MODEL], replicates: 1, concurrency: 8, maxTurns: 5, keep: true });
  near((await score({ t9: "wrong" }, { evaluator })).eval, 0.9);
  fs.utimesSync(path.join(suiteDir, "grade.cjs"), new Date(), new Date()); // touched, same bytes
  near((await score({ t9: "wrong" }, { evaluator })).eval, 0.9);
  fs.writeFileSync(path.join(suiteDir, "grade.cjs"), GRADER.replace('ans === "right" ? 1 : 0', "1"));
  try { await assert.rejects(score({ t9: "wrong" }, { evaluator }), refused(true, /edited/)); }
  finally { fs.writeFileSync(path.join(suiteDir, "grade.cjs"), GRADER); }
});

test("evidence survives a resume, and leads with how the run ended", async () => {
  const evaluator = makeEvaluator({ db, cfg, launcher: makeLauncher({ sandbox: "none", buildTimeoutMs: 60_000, buildHeartbeatMs: 60_000 }), models: [MODEL], replicates: 2, concurrency: 8, maxTurns: 5, keep: false });
  const { evalId } = await score({ t8: "max-turns", "t9#1": "api" }, { evaluator }); // partial → resumed below
  const before = db.excerptsFor(evalId).find((x) => x.task === "t8").excerpt;
  assert.match(before, /^═══ HOW THIS RUN ENDED ═══\nThe agent RAN OUT OF TURNS/);
  await evaluator.ensureEvaluated(db.evaluationById(evalId).genome_hash, { dir: suiteDir, ...loadSuite(suiteDir) });
  assert.equal(db.excerptsFor(evalId).find((x) => x.task === "t8").excerpt, before);
});

test("omnibox binds every directory a spawn declares, once", () => {
  const argv = omniboxArgs({ cwd: "/s", binds: ["/w", "/c", "/w", "/s"], egress: [], cmd: "x", args: [] });
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--bind"), ["/s", "/w", "/c"]);
});
