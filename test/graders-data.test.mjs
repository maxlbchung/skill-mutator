// Regression tests for the data-task graders and builders (spider, traceeval, mmtu,
// clean-csv-lite, spreadsheetbench). Each case copies a real run-eval.py next to a small
// synthetic fixture and spawns it the way the runner does — no downloads, no model calls.
// The properties guarded for every family:
//   - gold scores 1 on every test, doing nothing scores 0 on every test,
//   - a bad deliverable (missing, empty, garbage, a directory) scores 0 under the SAME test
//     names as gold, so a cell's mean always averages the same tests,
//   - a broken fixture exits 3 and writes no result.json: infrastructure failed, nothing was
//     measured, and the cell must not count as a zero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const building = (family) => path.join(REPO, "skills", family, "skill-building");
const python = ["python", "python3"].find((p) => spawnSync(p, ["-c", ""]).status === 0);
const skip = !python && "python unavailable on this host";
const skipXlsx = skip || (spawnSync(python, ["-c", "import openpyxl"]).status !== 0 && "openpyxl unavailable on this host");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "graders-data-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function py(code, ...args) {
  const r = spawnSync(python, ["-c", code, ...args], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// A suite dir holding the family's grader and one task, t1, with the given fixture files.
function makeSuite(family, fixture, extraFiles = []) {
  const dir = fs.mkdtempSync(path.join(tmp, `${family}-`));
  for (const f of ["run-eval.py", ...extraFiles]) fs.copyFileSync(path.join(building(family), f), path.join(dir, f));
  fs.mkdirSync(path.join(dir, "fixtures", "t1"), { recursive: true });
  for (const [name, data] of Object.entries(fixture))
    fs.writeFileSync(path.join(dir, "fixtures", "t1", name), typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  return dir;
}

const DIRECTORY = Symbol("deliverable is a directory");

// Grade one deliverable (null = missing). → { code, scores: {name: score} | null }
function grade(dir, name, content) {
  const cell = fs.mkdtempSync(path.join(tmp, "cell-"));
  const out = path.join(cell, "output", name);
  fs.mkdirSync(path.dirname(out));
  if (content === DIRECTORY) fs.mkdirSync(out);
  else if (content !== null) fs.writeFileSync(out, content);
  const result = path.join(cell, "result.json");
  const r = spawnSync(python, ["run-eval.py", "t1", cell, result], { cwd: dir, encoding: "utf-8" });
  const scores = fs.existsSync(result)
    ? Object.fromEntries(JSON.parse(fs.readFileSync(result, "utf-8")).tests.map((t) => [t.name, t.score])) : null;
  return { code: r.status, scores, stderr: r.stderr };
}

function checkContract(dir, name, { gold, noop }) {
  const g = grade(dir, name, gold);
  assert.ok(g.scores, g.stderr);
  const all = (v) => Object.fromEntries(Object.keys(g.scores).map((k) => [k, v]));
  assert.deepEqual(g.scores, all(1), "gold");
  for (const [label, content] of Object.entries({ noop, missing: null, empty: "", garbage: "\0{garbage", directory: DIRECTORY }))
    assert.deepEqual(grade(dir, name, content).scores, all(0), label);
}

function checkBroken(dir, name, gold, breakFixture) {
  breakFixture();
  for (const content of [gold, null]) {
    const r = grade(dir, name, content);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.scores, null, "no result.json");
  }
}

const importBuilder = (family) =>
  `import importlib.util,sys\nsys.path.insert(0, ${JSON.stringify(building(family))})\n` +
  `s=importlib.util.spec_from_file_location("b", ${JSON.stringify(path.join(building(family), "build-suites.py"))})\n` +
  `b=importlib.util.module_from_spec(s); s.loader.exec_module(b)\n`;

// ─── spider ──────────────────────────────────────────────────────────────────────────────────────

function spiderSuite(gold = "SELECT name FROM pet WHERE age > 2 ORDER BY age", order_matters = true) {
  const dir = makeSuite("spider", { "gold.json": { db_id: "pets", gold_sql: gold, order_matters } });
  fs.mkdirSync(path.join(dir, "databases"));
  py(`import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])
c.executescript("CREATE TABLE pet(name TEXT, age INT); INSERT INTO pet VALUES('rex',3),('tom; jr',5),('ann',1);")`, path.join(dir, "databases", "pets.sqlite"));
  return dir;
}

test("spider: contract, and an empty result never matches", { skip }, () => {
  const dir = spiderSuite();
  checkContract(dir, "query.sql", { gold: "SELECT name FROM pet WHERE age > 2 ORDER BY age;", noop: "-- nothing but a comment" });
  assert.equal(grade(dir, "query.sql", "SELECT 1 WHERE 0").scores.solved, 0);
  const reversed = grade(dir, "query.sql", "SELECT name FROM pet WHERE age > 2 ORDER BY age DESC").scores;
  assert.deepEqual(reversed, { execution_f1: 1, solved: 0 });
});

test("spider: semicolons in comments and strings do not end the statement", { skip }, () => {
  const dir = spiderSuite();
  for (const sql of [
    "-- pets; oldest last\nSELECT name FROM pet /* a; b */ WHERE age > 2 ORDER BY age",
    "\uFEFFSELECT name FROM pet WHERE age > 2 AND name <> 'x;--y' ORDER BY age; SELECT 1",
    "```sql\nSELECT name FROM pet WHERE age > 2 ORDER BY age\n```",
  ]) assert.equal(grade(dir, "query.sql", sql).scores.solved, 1, sql);
});

test("spider: broken gold or database exits 3 without a result", { skip }, () => {
  const gold = "SELECT name FROM pet";
  const noDb = spiderSuite();
  checkBroken(noDb, "query.sql", gold, () => fs.rmSync(path.join(noDb, "databases", "pets.sqlite")));
  checkBroken(spiderSuite("SELECT nope FROM pet"), "query.sql", gold, () => {});
  checkBroken(spiderSuite("SELECT name FROM pet WHERE age > 99"), "query.sql", gold, () => {});
});

test("spider builder: ORDER BY scope, ties, cartesian joins, literals, direction", { skip }, () => {
  const out = JSON.parse(py(importBuilder("spider") + `
import json, sqlite3
c = sqlite3.connect(":memory:")
c.executescript("CREATE TABLE t(a TEXT, n INT, w TEXT); INSERT INTO t VALUES('x',1,'98'),('y',2,'230'),('z',2,'1000');")
def run(q):
    try: return c.execute(q).fetchall(), None
    except Exception as e: return None, str(e)
tie = lambda q: [w for i, s in enumerate(b.selects(q)) for w in [b.order_error(run, s, i == 0)] if w]
print(json.dumps({
  "outer": b.is_sorted("SELECT a FROM t ORDER BY n"),
  "inner": b.is_sorted("SELECT a FROM t WHERE n = (SELECT n FROM t ORDER BY n LIMIT 1)"),
  "literal": b.is_sorted("SELECT a FROM t WHERE a = 'order by'"),
  "noTie": tie("SELECT a FROM t ORDER BY n LIMIT 1"),
  "tie": tie("SELECT a FROM t ORDER BY n DESC LIMIT 1"),
  "innerTie": tie("SELECT count(*) FROM t WHERE a = (SELECT a FROM t ORDER BY n DESC LIMIT 1)"),
  "openOrder": tie("SELECT a FROM t ORDER BY n"),
  "cartesian": [b.is_cartesian(q) for q in ("SELECT x.a FROM t AS x JOIN t AS y WHERE x.n > 1",
    "SELECT x.a FROM t AS x JOIN t AS y ON y.n = y.n", "SELECT x.a FROM t AS x JOIN t AS y ON x.n = y.n")],
  "textNumbers": [b.compares_text_numbers(q, b.text_number_columns(c)) for q in
    ("SELECT max(w) FROM t", "SELECT a FROM t ORDER BY w LIMIT 1", "SELECT w FROM t WHERE n > 1")],
  "direction": [b.question_error("Which has the fewest?", "SELECT a FROM t ORDER BY n DESC LIMIT 1"),
    b.question_error("Which has the most?", "SELECT a FROM t ORDER BY n DESC LIMIT 1")],
  "hidden": [b.literal_error("In the USA?", "", "SELECT 1 WHERE a = 'us'"), b.literal_error("In the USA?", "", "SELECT 1 WHERE a = 'USA'")],
  "spaces": b._fmt_val(" Jeb "),
}))`));
  assert.deepEqual([out.outer, out.inner, out.literal], [true, false, false]);
  assert.deepEqual(out.noTie, []);
  assert.deepEqual([out.tie.length, out.innerTie.length, out.openOrder.length], [1, 1, 1]);
  assert.deepEqual(out.cartesian, [true, true, false]);
  assert.deepEqual(out.textNumbers, [true, true, false]);
  assert.ok(out.direction[0] && !out.direction[1]);
  assert.ok(out.hidden[0] && !out.hidden[1]);
  assert.equal(out.spaces, "' Jeb '", "stored whitespace is visible to the solver");
});

// ─── traceeval ───────────────────────────────────────────────────────────────────────────────────

const GRAPH = { main: ["main.A.__init__", "main.run"], "main.run": ["main.A.go"] };

test("traceeval: contract, BOM tolerance, broken key exits 3", { skip }, () => {
  const dir = makeSuite("traceeval", { "expected.json": GRAPH, "meta.json": { language: "python" } }, ["normalize_edges.py"]);
  const gold = JSON.stringify(GRAPH);
  checkContract(dir, "callgraph.json", { gold, noop: "{}" });
  assert.equal(grade(dir, "callgraph.json", "\uFEFF" + gold).scores.solved, 1);
  const partial = grade(dir, "callgraph.json", JSON.stringify({ main: ["main.run", "main.bogus"] })).scores;
  assert.ok(partial.edge_f1 > 0 && partial.edge_f1 < 1 && partial.solved === 0);
  checkBroken(dir, "callgraph.json", gold, () => fs.writeFileSync(path.join(dir, "fixtures", "t1", "expected.json"), "{"));
});

test("traceeval builder: ground truth must follow the naming rule the prompt states", { skip }, () => {
  const out = JSON.parse(py(importBuilder("traceeval") + `
import json
src = """
class box:
    def go(self): return sorted([1], key=lambda x: x)
def f():
    def inner(): return any(x for x in [1])
    return inner()
box().go(); f()
"""
print(json.dumps([b.truth_error(src, g) for g in (
  {"main": ["main.box.go", "main.f"], "main.f": ["main.f.inner"], "main.f.inner": ["main.f.inner.<genexpr>"], "main.box.go": ["main.box.go.<lambda1>"]},
  {"main": ["main.box", "main.f"]}, {"main": ["main.f.select"]}, {"main": [42]})]))`));
  assert.equal(out[0], null);
  assert.ok(out.slice(1).every(Boolean), "class body as callee, non-lexical name, non-string");
});

// ─── mmtu ────────────────────────────────────────────────────────────────────────────────────────

test("mmtu: contract, stringified lists, oversized numbers, broken key exits 3", { skip }, () => {
  const key = { column_headers: ["Year", "Total"], cell: 12.5 };
  const dir = makeSuite("mmtu", { "expected.json": key });
  const name = path.basename(/DELIVERABLE = "(.+?)"/.exec(fs.readFileSync(path.join(dir, "run-eval.py"), "utf-8"))[1]);
  checkContract(dir, name, { gold: JSON.stringify(key), noop: "{}" });
  for (const list of ['["Year", "Total"]', "['Year', 'Total']"])
    assert.equal(grade(dir, name, "\uFEFF" + JSON.stringify({ column_headers: list, cell: "12.5" })).scores.solved, 1, list);
  assert.ok(grade(dir, name, `{"column_headers": "Year, Total", "cell": 1${"0".repeat(400)}}`).scores.leaf_accuracy === 0);
  checkBroken(dir, name, JSON.stringify(key), () => fs.rmSync(path.join(dir, "fixtures", "t1", "expected.json")));
});

// ─── clean-csv-lite ──────────────────────────────────────────────────────────────────────────────

test("clean-csv: contract on generated tasks, encodings, and damage costs", { skip }, () => {
  const files = JSON.parse(py(importBuilder("clean-csv-lite") + `
import json
b.suitegen.assert_disjoint([b.theme_values(t) for t in b.THEMES.values()], lambda v: v, "vocabulary value")
print(json.dumps({s: {**m, **g} for s in b.THEMES for m, g, _ in [b.dataset_files(7, s)]}))`));
  for (const fixture of Object.values(files)) {
    const dir = makeSuite("clean-csv-lite", fixture);
    const truth = fixture["truth.csv"];
    checkContract(dir, "cleaned.csv", { gold: truth, noop: fixture["original.csv"] });
    const [header, ...rows] = truth.trimEnd().split("\n");
    const cells = rows.map((r) => r.split(","));
    const csv = (rs, h = header) => [h, ...rs.map((r) => r.join(","))].join("\r\n") + "\r\n";
    const g = (content) => grade(dir, "cleaned.csv", content).scores;

    assert.equal(g("\uFEFF" + csv(cells)).solved, 1, "BOM and CRLF");
    assert.equal(g(csv(cells.map((r) => r.map((v, i) => (i === 2 || i === 3 ? v.toUpperCase() : v))))).solved, 1, "any consistent casing");
    const nbsp = g(Buffer.from(csv(cells.map((r, k) => (k ? r : r.map((v, i) => (i === 2 ? v + "\u00a0" : v))))), "latin1"));
    assert.ok(nbsp.solved === 0 && nbsp.encoding > 0.5 && nbsp.dedup === 1, "one stray cp1252 byte costs its cell, not the file");
    assert.equal(g(csv([...cells, ...cells.slice(0, 20).map((r, k) => [`Z${k}`, ...r.slice(1)])])).dedup, 0, "invented rows");
    assert.equal(g(csv(cells.map((r) => [r[0], "", ...r.slice(2)]))).nulls, 0, "wiped identifier column");
    assert.equal(g(csv(cells.map((r) => [...r.slice(0, 3), "atlantis", ...r.slice(4)]))).encoding, 0, "all categories merged");
    assert.equal(g(csv(cells.map((r) => [...r, "x"]), header + ",note")).solved, 0, "added column");
  }
  const dir = makeSuite("clean-csv-lite", files.val);
  checkBroken(dir, "cleaned.csv", files.val["truth.csv"], () => fs.rmSync(path.join(dir, "fixtures", "t1", "manifest.json")));
});

// ─── spreadsheetbench ────────────────────────────────────────────────────────────────────────────

test("spreadsheetbench: contract, breaking right cells costs, broken golden exits 3", { skip: skipXlsx }, () => {
  const src = fs.mkdtempSync(path.join(tmp, "xlsx-"));
  py(`import openpyxl,sys\nfor name, vals in {"input": [1,2,3,4,None,None], "golden": [1,2,3,4,5,6], "half": [1,2,3,4,5,None], "broke": [0,2,3,4,5,6]}.items():
    wb=openpyxl.Workbook(); ws=wb.active; ws.title="S"
    for i, v in enumerate(vals, 1): ws.cell(i, 1).value = v
    wb.save(f"{sys.argv[1]}/{name}.xlsx")`, src);
  const book = (n) => fs.readFileSync(path.join(src, `${n}.xlsx`));
  const dir = makeSuite("spreadsheetbench", {
    "gold.json": { segments: [{ sheet: "S", range: "A1:A6", bounds: [1, 1, 1, 6] }] },
    "input.xlsx": book("input"), "golden.xlsx": book("golden"),
  });
  checkContract(dir, "output.xlsx", { gold: book("golden"), noop: book("input") });
  assert.deepEqual(grade(dir, "output.xlsx", book("half")).scores, { cell_accuracy: 0.5, solved: 0 });
  assert.deepEqual(grade(dir, "output.xlsx", book("broke")).scores, { cell_accuracy: 0.5, solved: 0 });
  checkBroken(dir, "output.xlsx", book("golden"), () => fs.writeFileSync(path.join(dir, "fixtures", "t1", "golden.xlsx"), "not a workbook"));
});

// ─── suitegen ────────────────────────────────────────────────────────────────────────────────────

test("split_grouped keeps groups whole, is deterministic, and spans groups first", { skip }, () => {
  const out = JSON.parse(py(importBuilder("spider") + `
import json
items = [{"id": f"i{k}", "g": f"g{k % 25}"} for k in range(100)]
deal = lambda xs: b.suitegen.split_grouped(xs, id_of=lambda x: x["id"], group_of=lambda x: x["g"])
a, z = deal(items), deal(items[::-1])
try: b.suitegen.assert_disjoint([[1, 2], [2]], lambda x: x); leaked = False
except AssertionError: leaked = True
print(json.dumps({"same": a == z, "groups": [sorted({x["g"] for x in w}) for w in a], "first": [len({x["g"] for x in w[:5]}) for w in a], "n": sum(map(len, a)), "leaked": leaked}))`));
  assert.ok(out.same && out.leaked);
  assert.equal(out.n, 100);
  assert.deepEqual(out.groups.map((g) => g.length), [5, 5, 15]);
  assert.equal(new Set(out.groups.flat()).size, 25);
  assert.deepEqual(out.first, [5, 5, 5]);
});
