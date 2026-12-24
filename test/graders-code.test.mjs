// The graders and suite tooling of the code/puzzle families, on small synthetic suites: a bad
// deliverable always scores 0 under the same test names, a broken suite exits 3 without a result,
// known ways to earn an undeserved score earn nothing. Offline; each part skips when its
// interpreter or packages are not installed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tools = path.join(root, ".claude", "skills", "benchmark-to-suite", "scripts");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "graders-code-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const works = (cmd, ...args) => spawnSync(cmd, args, { windowsHide: true }).status === 0;
const python = ["python", "python3"].find((p) => works(p, "-c", "import sys; sys.exit(sys.version_info < (3, 10))"));
const needPython = { skip: python ? false : "python 3.10+ not installed" };
const needLua = { skip: python && works(process.env.LUA_EXE || "lua", "-v") ? false : "lua not installed" };
const needRacket = { skip: python && works(process.env.RACKET_EXE || "racket", "--version") ? false : "racket not installed" };
const needData = { skip: python && works(python, "-c", "import numpy, pandas, scipy, sklearn") ? false : "numpy/pandas/scipy/sklearn not installed" };

const grader = (skill) => path.join(root, "skills", skill, "skill-building", "run-eval.py");
let serial = 0;
const freshDir = (name) => {
  const d = path.join(tmp, `${++serial}-${name}`);
  fs.mkdirSync(d);
  return d;
};
function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  }
}

// A one-task suite around `script`; returns grade(deliverable) -> { code, tests, mean, err }.
// deliverable: text or Buffer, null for none, DIR for a directory in its place.
const DIR = Symbol("directory");
function suite(script, deliverable, fixture) {
  const dir = freshDir("suite");
  fs.copyFileSync(script, path.join(dir, "run-eval.py"));
  write(path.join(dir, "fixtures", "t1"), fixture);
  return (body, env = {}) => {
    const cell = freshDir("cell");
    const target = path.join(cell, "output", deliverable);
    if (body === DIR) fs.mkdirSync(target, { recursive: true });
    else if (body !== null) write(cell, { [`output/${deliverable}`]: body });
    const result = path.join(cell, "result.json");
    const p = spawnSync(python, ["run-eval.py", "t1", cell, result],
      { cwd: dir, encoding: "utf-8", windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env } });
    const out = { code: p.status, tests: null, err: p.stderr };
    if (fs.existsSync(result)) {
      const { tests } = JSON.parse(fs.readFileSync(result, "utf-8"));
      out.tests = Object.fromEntries(tests.map((t) => [t.name, t.score]));
      out.mean = tests.reduce((a, t) => a + t.score, 0) / tests.length;
    }
    return out;
  };
}

function badOutputScoresZero(grade, good) {
  const right = grade(good);
  assert.equal(right.mean, 1, `the correct deliverable: ${JSON.stringify(right)}`);
  assert.equal(grade("﻿" + good).mean, 1, "a byte-order mark costs nothing");
  for (const [what, body] of [["missing", null], ["empty", ""], ["directory", DIR], ["not UTF-8", Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x81])]]) {
    const r = grade(body);
    assert.equal(r.code, 0, `${what}: ${r.err}`);
    assert.equal(r.mean, 0, what);
    assert.deepEqual(Object.keys(r.tests), Object.keys(right.tests), `${what}: same test names`);
  }
}

function exits3(r) {
  assert.equal(r.code, 3, r.err);
  assert.equal(r.tests, null, "no result is written");
}

// ─── shared templates ───────────────────────────────────────────────────────────────────────────

const runProgram = path.join(tools, "graders", "run-program.py");
const doubling = { tests: [1, 2, 5, 40].map((n) => ({ input: `${n}\n`, output: `${2 * n}\n` })) };

test("run-program: scores, bad output, broken key", needPython, () => {
  const grade = suite(runProgram, "solution.py", { "tests.json": doubling });
  badOutputScoresZero(grade, "print(2 * int(input()))\n");
  assert.deepEqual(grade("print(2)\n").tests, { pass_rate: 0.25, solved: 0 });
  exits3(suite(runProgram, "solution.py", {})("print(1)\n"));
  exits3(suite(runProgram, "solution.py", { "tests.json": '{"tests": [' })("print(1)\n"));
});

test("run-program: the program cannot read the key next to it, nor fill memory with output", needPython, () => {
  const grade = suite(runProgram, "solution.py", { "tests.json": doubling });
  assert.equal(grade("import json\nx = input()\nfor t in json.load(open('fixtures/t1/tests.json'))['tests']:\n    if t['input'].strip() == x: print(t['output'])\n").mean, 0);
  assert.equal(grade("while True: print('x' * 100000)\n").mean, 0);
});

test("match-json: bad output, broken key", needPython, () => {
  const script = path.join(tools, "graders", "match-json.py");
  const name = fs.readFileSync(script, "utf-8").match(/^\w+ = "(\w+\.json)"/m)[1];
  badOutputScoresZero(suite(script, name, { "expected.json": { a: 1, b: ["x", "y"] } }), '{"a": 1, "b": ["x", "y"]}');
  exits3(suite(script, name, {})("{}"));
});

test("cap_tests drops oversized tests and keeps the largest that fits", needPython, () => {
  const r = spawnSync(python, ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import suitegen
t = [{"input": "x" * n, "output": ""} for n in (5000, 1, 2, 3, 4, 5, 6, 700, 8, 9)]
f = lambda **k: [len(x["input"]) for x in suitegen.cap_tests(t, **k)[0]]
print(json.dumps([f(max_tests=4, max_test_bytes=1000, max_bytes=10**6), f(max_tests=9, max_test_bytes=1000, max_bytes=705), f(max_test_bytes=0)]))
`, tools], { encoding: "utf-8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
  const [spread, tight, none] = JSON.parse(r.stdout || assert.fail(r.stderr));
  assert.equal(spread.length, 4);
  assert.ok(spread.includes(700) && spread.includes(1) && !spread.includes(5000));
  assert.ok(tight.includes(700) && tight.reduce((a, b) => a + b) <= 705);
  assert.deepEqual(none, []);
});

// ─── canitedit ──────────────────────────────────────────────────────────────────────────────────

const cie = {
  "tests.py": "for i in range(4):\n    assert half(2 * i) == i\nassert half(-2) == -1\ntry:\n    half('x')\n    assert False\nexcept TypeError:\n    pass\n",
  "grade.json": { gold_asserts: 5, before_pass_rate: 0.2 },
};
const half = "def half(x):\n    if isinstance(x, str): raise TypeError(x)\n    return x // 2\n";

test("canitedit: the unedited code scores 0, a correct edit 1, whatever its main guard does", needPython, () => {
  const grade = suite(grader("canitedit"), "edited.py", cie);
  badOutputScoresZero(grade, half);
  assert.equal(grade(half + "if __name__ == '__main__':\n    raise SystemExit(input())\n").mean, 1);
  assert.equal(grade("def half(x):\n    if x == 0: return 0\n    return x / 0\n").mean, 0, "1 of 5 is what the starting code passes");
  const crashes = grade("def half(x):\n    if x == 4: raise SystemExit\n    return x // 2\n").tests;
  assert.equal(crashes.solved, 0);
  assert.ok(Math.abs(crashes.pass_rate - (2 / 5 - 0.2) / 0.8) < 1e-5, `stops after 2 of 5: ${crashes.pass_rate}`);
});

test("canitedit: exiting early or forging counts earns nothing; a broken key exits 3", needPython, () => {
  const grade = suite(grader("canitedit"), "edited.py", cie);
  assert.equal(grade(half + "import os; os._exit(0)\n").mean, 0);
  assert.equal(grade("import sys\nfor k, v in list(globals().items()):\n    if k.startswith('_r'): [v(True) for _ in range(9)]\nsys.exit(0)\n").mean, 0);
  exits3(suite(grader("canitedit"), "edited.py", { ...cie, "tests.py": "assert (" })(half));
  exits3(suite(grader("canitedit"), "edited.py", { ...cie, "tests.py": "import no_such_module\nassert True\n" })(half));
  exits3(suite(grader("canitedit"), "edited.py", { "tests.py": cie["tests.py"] })(half));
});

// ─── MultiPL-E ──────────────────────────────────────────────────────────────────────────────────

const luaFixture = {
  "meta.json": { function: "add", checks: 3 },
  "tests.lua": "return function(candidate)\n  return {\n    function() assert(candidate(1, 2) == 3) end,\n    function() assert(candidate(0, 0) == 0) end,\n    function() assert(candidate(7, 1) == 8) end\n  }\nend\n",
};

test("lua: module return, prints and one endless input", needLua, () => {
  const grade = suite(grader("multipl-lua"), "solution.lua", luaFixture);
  const add = "local function add(a, b)\n  return a + b\nend\n";
  badOutputScoresZero(grade, add);
  assert.equal(grade(add + "io.write('demo')\nreturn add\n").mean, 1);
  assert.equal(grade(add + "return { add = add }\n").mean, 1);
  assert.equal(grade("function add(a, b)\n  while a == 7 do end\n  return a + b\nend\n").tests.pass_rate.toFixed(3), "0.667");
  assert.equal(grade("local function add() return 9 end\nprint('\\n##RESULT## 3/3')\nos.exit(0)\n").mean, 0);
  assert.equal(grade("local function add() return 9 end\nassert = print\nerror = print\npcall = function() return true end\n").mean, 0);
  exits3(grade(add, { LUA_EXE: path.join(tmp, "no-such-lua") }));
  exits3(suite(grader("multipl-lua"), "solution.lua", { ...luaFixture, "tests.lua": "return 1" })(add));
  exits3(suite(grader("multipl-lua"), "solution.lua", { ...luaFixture, "meta.json": { function: "add", checks: 4 } })(add));
});

test("racket: prints, comments above #lang, early exit", needRacket, () => {
  const fixture = {
    "meta.json": { function: "add", checks: 2 },
    "tests.rkt": "(lambda (candidate) (list (lambda () (equal? (candidate 1 2) 3)) (lambda () (equal? (candidate 0 0) 0))))\n",
  };
  const grade = suite(grader("multipl-racket"), "solution.rkt", fixture);
  const add = "#lang racket\n(define (add a b) (+ a b))\n";
  badOutputScoresZero(grade, add);
  assert.equal(grade("; adds\n" + add + "(display \"demo\")").mean, 1);
  assert.equal(grade("#lang racket\n(define (add a b) 0)\n").tests.pass_rate, 0.5);
  assert.equal(grade("#lang racket\n(define (add a b) 9)\n(printf \"\\n##RESULT## 2/2\\n\")\n(exit 0)\n").mean, 0);
  exits3(grade(add, { RACKET_EXE: path.join(tmp, "no-such-racket") }));
  exits3(suite(grader("multipl-racket"), "solution.rkt", { ...fixture, "tests.rkt": "(lambda (" })(add));
});

// ─── dscodebench ────────────────────────────────────────────────────────────────────────────────

test("dscodebench: scalar kinds, partial credit, reference failure", needData, () => {
  const fixture = {
    "gold.py": "import numpy as np\ndef mean(xs):\n    return np.mean(xs)\n",
    "testgen.py": "import random\ndef test_case_input_generator(n=4):\n    return [([random.random() for _ in range(5)],) for _ in range(n)]\n",
    "grade.json": { func: "mean", unpack: true, n_tests: 4, timeout_sec: 60 },
  };
  const grade = suite(grader("dscodebench"), "solution.py", fixture);
  badOutputScoresZero(grade, "def mean(xs):\n    return sum(xs) / len(xs)\n");
  assert.equal(grade("import random\ndef mean(xs):\n    random.random()\n    return sum(xs) / 5\n").mean, 1, "an extra random draw changes nothing");
  assert.equal(grade("n = 0\ndef mean(xs):\n    global n\n    n += 1\n    if n == 2: raise ValueError\n    return sum(xs) / 5\n").tests.pass_rate, 0.75);
  assert.equal(grade("import os\nn = 0\ndef mean(xs):\n    global n\n    n += 1\n    if n == 3: os._exit(0)\n    return sum(xs) / 5\n").tests.pass_rate, 0.5, "calls before a crash count");
  exits3(suite(grader("dscodebench"), "solution.py", { ...fixture, "gold.py": "def mean(xs):\n    raise OSError\n" })("def mean(xs): return 0\n"));
});

// ─── cipherbank, demo ───────────────────────────────────────────────────────────────────────────

test("cipherbank: handing back the ciphertext earns nothing", needPython, () => {
  const grade = suite(grader("cipherbank"), "answer.txt", { "expected.json": { plaintext: "Meet Ann at 9", ciphertext: "Zrrg Naa ng 9" } });
  badOutputScoresZero(grade, "meet ann  at 9\n");
  assert.equal(grade("Zrrg Naa ng 9").mean, 0);
  const near = grade("Meet Anna at 9").tests;
  assert.ok(near.levenshtein_similarity > 0.8 && near.solved === 0, JSON.stringify(near));
  exits3(suite(grader("cipherbank"), "answer.txt", {})("x"));
});

test("demo graders: a directory or undecodable file scores 0, a missing fixture exits 3", needPython, () => {
  for (const split of ["train", "val", "test"]) {
    const script = path.join(root, "demo", "suites", `clean-${split}`, "run-eval.py");
    badOutputScoresZero(suite(script, "cleaned.csv", { "original.csv": "Name,City\n Bob ,ROME\nbob,rome\n,\n" }), "name,city\nbob,rome\n");
    exits3(suite(script, "cleaned.csv", {})("name\n"));
  }
});

// ─── validate.mjs, audit-tasks.mjs ──────────────────────────────────────────────────────────────

function twoSplits(script, change = () => {}) {
  const skill = freshDir("skill");
  const tasks = { "x-train-lite": ["a", "b"], "x-val-lite": ["c", "d"] };
  change(tasks);
  for (const [name, ids] of Object.entries(tasks)) {
    const dir = path.join(skill, "eval", name);
    write(dir, {
      "suite.md": `---\nname: ${name}\nsplit: "${name.split("-")[1]}"\nrunner: ["${python}", "run-eval.py"]\nmin_hidden_tests: 4\n---\nprose\n`,
      "tasks.jsonl": ids.map((id, i) => JSON.stringify({ id: `t${i + 1}`, prompt: `Write output/solution.py. ${id}`, inputs: ["question.txt"], required: ["solution.py"] })).join("\n") + "\n",
      "run-eval.py": script,
    });
    ids.forEach((id, i) => {
      write(path.join(dir, "fixtures", `t${i + 1}`), { "question.txt": `Double the number (${id}).`, "tests.json": doubling, "meta.json": { source_id: id } });
      write(path.join(skill, "skill-building", "data", "gold", name, `t${i + 1}`), { "solution.py": "print(2 * int(input()))\n" });
    });
  }
  write(path.join(skill, "skill-building"), { "suite-manifest.json": { suites: Object.fromEntries(Object.entries(tasks).map(([n, ids]) => [n, ids.map((id) => ({ id }))])) } });
  const p = spawnSync(process.execPath, [path.join(tools, "validate.mjs"), ...Object.keys(tasks).map((n) => path.join(skill, "eval", n)), "--tasks", "1"], { encoding: "utf-8" });
  return { code: p.status, text: p.stdout + p.stderr, skill };
}

test("validate: a sound pair of suites passes", needPython, () => {
  const r = twoSplits(fs.readFileSync(runProgram, "utf-8"));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /1 with a reference solution/);
  assert.match(r.text, /warning: only 2 val tasks/);
});

test("validate: an instance in two splits and a grader that likes everything fail", needPython, () => {
  const overlap = twoSplits(fs.readFileSync(runProgram, "utf-8"), (t) => { t["x-val-lite"][0] = "a"; });
  assert.equal(overlap.code, 1);
  assert.match(overlap.text, /split overlap: 1 task\(s\) also in x-train-lite — t1 \(a\)/);
  const generous = twoSplits('import json, random, sys\njson.dump({"schemaVersion": 1, "tests": [{"name": str(random.random()), "score": 1.0}]}, open(sys.argv[3], "w"))\n');
  assert.equal(generous.code, 1);
  for (const m of [/no deliverable is graded as solved/, /test names change/, /handed back is graded as solved/, /twice differs/, /answer key missing: still graded/]) {
    assert.match(generous.text, m);
  }
});

test("audit-tasks shows the judge small tests that follow a huge one, and says what it cut", needPython, () => {
  const { skill } = twoSplits("");
  const dir = path.join(skill, "eval", "x-train-lite");
  write(path.join(dir, "fixtures", "t1"), { "tests.json": { tests: [{ input: "9".repeat(200_000), output: "0" }, { input: "SMALL-CASE", output: "1" }] } });
  const judge = path.join(tmp, "judge.mjs");
  fs.writeFileSync(judge, `import fs from "node:fs";
const seen = fs.readFileSync(0, "utf-8").includes("SMALL-CASE");
console.log(JSON.stringify({ result: JSON.stringify({ verdict: seen ? "ok" : "faulty", reason: "not shown" }), total_cost_usd: 0 }));`);
  const p = spawnSync(process.execPath, [path.join(tools, "audit-tasks.mjs"), dir, "--only", "a", "--dry-run"],
    { encoding: "utf-8", env: { ...process.env, SKILL_EVAL_REAL_CLAUDE_BIN: judge } });
  assert.match(p.stdout, /id a \(x-train-lite\/t1\): ok \[judged on a part: tests\.json: 1 long strings shortened\]/, p.stdout + p.stderr);
});

// ─── the committed deals ────────────────────────────────────────────────────────────────────────

for (const skill of ["livecodebench", "canitedit", "multipl-lua", "multipl-racket", "dscodebench", "cipherbank"]) {
  test(`${skill}: committed splits are disjoint, tiers nested, nothing blocklisted`, () => {
    const read = (f) => {
      const p = path.join(root, "skills", skill, "skill-building", f);
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) : { entries: [] };
    };
    const blocked = new Set(read("task-blocklist.json").entries.map((e) => String(e.id)));
    const splits = { train: [], val: [], test: [] };
    for (const [suite, tasks] of Object.entries(read("suite-manifest.json").suites)) {
      const ids = tasks.map((t) => String(t.id));
      assert.equal(new Set(ids).size, ids.length, `${suite}: an instance twice`);
      assert.deepEqual(ids.filter((id) => blocked.has(id)), [], `${suite}: blocklisted`);
      splits[suite.split("-")[1]].push(ids);
    }
    const all = Object.values(splits).map((tiers) => {
      const [big, small] = tiers.sort((a, b) => b.length - a.length);
      assert.deepEqual(small.filter((id) => !big.includes(id)), [], "the small tier is part of the big one");
      return big;
    });
    assert.equal(new Set(all.flat()).size, all.flat().length, "an instance is in two splits");
  });
}
