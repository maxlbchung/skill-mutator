// agents/claude-mutator.mjs as a process, against a scripted stand-in for `claude`: what it may touch, what it
// does with a session that ended badly, and what it hands back to the loop.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildMutatePrompt, deniedSkillEdits, metaArgs, mutateArgs, PERMISSIONS_ENV } from "../agents/claude-mutator.mjs";
import { mutate, scrubTranscript } from "../scripts/mutate.js";

const AGENT = path.resolve(import.meta.dirname, "..", "agents", "claude-mutator.mjs");

// A stand-in that records its argv/env, edits the skill if told to, and ends with the given result event.
function session({ edit = true, result = {}, text = '{"summary":"s","reasoning":"r"}', exit = 0, env = {} }) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "mutator-agent-"));
  const skill = path.join(box, "skill");
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: x\ndescription: d\n---\nbody\n");
  fs.writeFileSync(path.join(box, "briefing.md"), "BRIEFING");
  const bin = path.join(box, "claude.mjs");
  fs.writeFileSync(bin, `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(path.join(box, "seen.json"))}, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }));
${edit ? 'fs.appendFileSync("SKILL.md", "more\\n");' : ""}
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: ${JSON.stringify(text)} }] } }));
console.log(JSON.stringify(${JSON.stringify({ type: "result", subtype: "success", result: text, permission_denials: [], ...result })}));
process.exitCode = ${exit};
`);
  const r = spawnSync(process.execPath, [AGENT, "mutate", "--out", skill, "--history", path.join(box, "briefing.md"), "--log", path.join(box, "mutate.log")],
    { encoding: "utf-8", timeout: 30_000, env: { ...process.env, SKILL_EVAL_REAL_CLAUDE_BIN: bin, ...env } });
  return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()), stderr: r.stderr, skill, seen: () => JSON.parse(fs.readFileSync(path.join(box, "seen.json"), "utf-8")) };
}

test("the mutator is confined to its container, and bypass is an explicit choice", () => {
  const args = mutateArgs("m");
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(args[args.indexOf("--add-dir") + 1], "..");
  for (const rule of args.slice(args.indexOf("--allowedTools") + 1)) assert.match(rule, /^(Edit|Write)\(\.\/\*\*\)$|^Bash\((rm|mv|mkdir) \*\)$/);
  assert.deepEqual(metaArgs().slice(-2), ["--tools", ""], "the lessons step gets no tools");
  process.env[PERMISSIONS_ENV] = "bypass";
  try { assert.ok(mutateArgs().includes("--dangerously-skip-permissions")); } finally { delete process.env[PERMISSIONS_ENV]; }
  process.env[PERMISSIONS_ENV] = "off";
  try { assert.throws(() => mutateArgs(), /must be "container" or "bypass"/); } finally { delete process.env[PERMISSIONS_ENV]; }
});

test("a session sees no session or harness variables, and text after the JSON does not lose it", () => {
  const s = session({ text: '{"summary":"s","reasoning":"r"}\nThat is all.', env: { CLAUDE_CODE_EFFORT_LEVEL: "high", SKILL_EVAL_DATA_DIR: "/secret" } });
  assert.equal(s.code, 0);
  assert.deepEqual(s.out, { summary: "s", reasoning: "r" });
  const { env, argv } = s.seen();
  assert.ok(!env.includes("CLAUDE_CODE_EFFORT_LEVEL") && !env.includes("SKILL_EVAL_DATA_DIR"));
  assert.ok(env.includes("CLAUDE_CODE_DISABLE_CLAUDE_MDS"));
  assert.ok(argv.includes("--strict-mcp-config"));
});

test("hitting the turn limit hands over the edits; without edits it is a failure", () => {
  const cap = { subtype: "error_max_turns", is_error: true, result: undefined };
  const kept = session({ result: cap, text: "still working", exit: 1 });
  assert.equal(kept.code, 0);
  assert.match(kept.out.stopped, /turn limit/);
  assert.equal(session({ result: cap, edit: false, exit: 1 }).code, 1);
});

test("refused edits to the skill fail the mutate and name the override", () => {
  const deny = (file) => ({ permission_denials: [{ tool_name: "Write", tool_input: { file_path: file } }] });
  const inside = session({ result: deny("SKILL.md") });
  assert.equal(inside.code, 1, "even with another edit on disk: the change is incomplete");
  assert.match(inside.stderr, /refused edits to the skill itself \(Write SKILL\.md\).*SKILL_EVAL_MUTATOR_PERMISSIONS=bypass/);
  assert.equal(session({ result: deny("/elsewhere/x.md") }).code, 0, "overreach outside the skill is just refused");
  const stuck = session({ edit: false, result: { permission_denials: [{ tool_name: "Bash", tool_input: { command: "sed -i s/a/b/ SKILL.md" } }] } });
  assert.equal(stuck.code, 1);
  assert.match(stuck.stderr, /no change, and the CLI refused tool calls \(Bash sed/);
});

test("deniedSkillEdits ignores siblings of the skill dir and the CLI's own protected directories", () => {
  const d = (file_path) => ({ tool_name: "Edit", tool_input: { file_path } });
  const out = path.resolve("/box/skill");
  assert.equal(deniedSkillEdits([d(path.resolve("/box/evidence/a.md")), d(path.join(out, ".git", "x")), d(path.resolve("/box/skill2/a"))], out).length, 0);
  assert.equal(deniedSkillEdits([d(path.join(out, "ref", "a.md"))], out).length, 1);
});

test("a repair prompt asks for the repair only; a normal one says where the agent may look", () => {
  const fix = buildMutatePrompt({ fix: "WHAT BROKE", briefing: "B" });
  assert.match(fix, /adding no other change/);
  assert.match(fix, /describing the REPAIR/);
  for (const p of [fix, buildMutatePrompt({ briefing: "B" })]) assert.match(p, /Do not look elsewhere/);
});

test("mutate(): a missing summary falls back to the files changed, and an objective is passed on", async () => {
  const run = async (stdout, extra = "") => {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), "mutate-summary-"));
    const base = path.join(box, "base");
    fs.mkdirSync(base);
    fs.writeFileSync(path.join(base, "SKILL.md"), "a\n");
    const launcher = { run: async (_c, _a, { cwd }) => { fs.writeFileSync(path.join(cwd, "skill", "new.md"), extra); return { code: 0, stdout, stderr: "" }; } };
    return mutate(base, path.join(box, "c"), { launcher });
  };
  assert.equal((await run("garbage")).summary, "(no summary; files changed: new.md)");
  assert.equal((await run('{"summary":null,"stopped":"stopped at the 9-turn limit"}')).summary, "(no summary; stopped at the 9-turn limit; files changed: new.md)");
  const full = await run('{"summary":"s","reasoning":"r","objective":"o"}');
  assert.deepEqual([full.summary, full.reasoning, full.objective], ["s", "r", "o"]);
});

test("staged solve transcripts lose the system events that name the operator's setup", () => {
  const keep = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: 'the "system" word' }] } });
  assert.equal(scrubTranscript(`${JSON.stringify({ type: "system", subtype: "init", cwd: "/home/me/repo" })}\n${keep}\nnot json "system"`), `${keep}\nnot json "system"`);
});
