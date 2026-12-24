// checkReferences: skill/ mentions + md links must resolve inside the genome; fenced code blocks are
// never scanned; parenthesized / titled / <>-wrapped link targets parse. Plus the structural passes:
// reserved names (paths the snapshot silently drops) and reachability (every file must be reachable
// from SKILL.md through a chain of references; chains through other .md files are allowed).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkReferences, describeProblem } from "../scripts/critic.js";

function genome(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "critic-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test("valid skill/ references and md links pass", () => {
  const dir = genome({
    "SKILL.md": "Read `./skill/rules.json` and see [examples](examples.md#worked-examples).",
    "rules.json": "[]",
    "examples.md": "# Worked examples\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a skill/ pointer to a missing file is broken", () => {
  const dir = genome({ "SKILL.md": "Apply `./skill/gone.json` rules." });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.equal(r.broken[0].kind, "missing-skill-file");
});

test("references inside fenced code blocks are ignored", () => {
  const dir = genome({
    "SKILL.md": "Example transcript:\n\n```\ncat skill/imaginary.txt\n[link](nowhere.md)\n```\n\nDone.",
  });
  assert.equal(checkReferences(dir).ok, true);
});

test("inline code spans ARE still checked", () => {
  const dir = genome({ "SKILL.md": "Read `skill/missing.json` first." });
  assert.equal(checkReferences(dir).ok, false);
});

test("a missing md link target is broken; parens and titles in targets parse", () => {
  const dir = genome({
    "SKILL.md": '[a](gone.md) and [b](file(1).md) and [c](real.md "a title")',
    "file(1).md": "# ok\n",
    "real.md": "# ok\n",
  });
  const r = checkReferences(dir);
  assert.equal(r.broken.length, 1);
  assert.equal(r.broken[0].ref, "gone.md");
});

test("a missing anchor is broken; headings inside fences do not count", () => {
  const dir = genome({
    "SKILL.md": "[x](doc.md#real) [y](doc.md#fake) [z](doc.md#fenced)",
    "doc.md": "# Real\n\n```\n# Fenced\n```\n",
  });
  const kinds = checkReferences(dir).broken.map((b) => b.ref).sort();
  assert.deepEqual(kinds, ["doc.md#fake", "doc.md#fenced"]);
});

test("escapes (.. and absolute) are broken", () => {
  const dir = genome({ "SKILL.md": "See `skill/../../etc/passwd` and [x](../outside.md)." });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.deepEqual([...new Set(r.broken.map((b) => b.kind))], ["escape"]);
});

test("`..` that stays inside the skill is an ordinary link, even into a directory named like a staged one", () => {
  const files = {
    "SKILL.md": "---\nname: x\ndescription: y\n---\nSee [a](references/a.md). Run ./skill/scripts/run.py\n",
    "references/a.md": "Rules: [r](../guide/rules.md#rules).\n",
    "guide/rules.md": "# Rules\nok\n",
    "scripts/run.py": "open('../tasks/x.txt')\n",
    "tasks/x.txt": "x\n",
  };
  assert.deepEqual(checkReferences(genome(files)), { ok: true, broken: [] });
  // The same words with nothing of that name in the skill point at the mutator's staging area.
  const { "guide/rules.md": _g, "tasks/x.txt": _t, ...bare } = files;
  assert.deepEqual(checkReferences(genome(bare)).broken.map((b) => `${b.kind} ${b.file}`).sort(),
    ["container-path references/a.md", "container-path scripts/run.py", "missing-doc references/a.md"]);
  // An own reference first does not hide a staging pointer after it.
  const mixed = { ...files, "references/a.md": files["references/a.md"] + "Then ../evidence/current/t1.md\n" };
  assert.deepEqual(checkReferences(genome(mixed)).broken.map((b) => b.ref), ["../evidence/"]);
});

test("an unreferenced file is an orphan", () => {
  const dir = genome({
    "SKILL.md": "No references here.",
    "notes.md": "# Orphaned\n",
  });
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.deepEqual(r.broken, [{ file: "notes.md", ref: "notes.md", kind: "orphan" }]);
});

test("a reference chain SKILL.md -> a.md -> b.md makes both reachable", () => {
  const dir = genome({
    "SKILL.md": "Start with [the guide](a.md).",
    "a.md": "# Guide\n\nDetails in [b](b.md).",
    "b.md": "# Details\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("non-.md leaves are reachable via skill/ mentions and via md links", () => {
  const dir = genome({
    "SKILL.md": "Apply `./skill/rules.json`; see [the data](fixtures.csv) too.",
    "rules.json": "[]",
    "fixtures.csv": "a,b\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a directory reference marks its whole subtree reachable", () => {
  const dir = genome({
    "SKILL.md": "Worked examples live in `./skill/examples/`.",
    "examples/one.md": "# One\n",
    "examples/two.txt": "two",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("a file referenced only inside a fence is an orphan", () => {
  const dir = genome({
    "SKILL.md": "Transcript:\n\n```\ncat skill/notes.md\n```\n",
    "notes.md": "# Fenced-only\n",
  });
  const kinds = checkReferences(dir).broken.map((b) => b.kind);
  assert.deepEqual(kinds, ["orphan"]);
});

test("a file referenced from an ORPHANED md is still an orphan (edges only from reachable files)", () => {
  const dir = genome({
    "SKILL.md": "Nothing referenced.",
    "island.md": "[deep](deep.md)",
    "deep.md": "# Deep\n",
  });
  const orphans = checkReferences(dir).broken.filter((b) => b.kind === "orphan").map((b) => b.file).sort();
  assert.deepEqual(orphans, ["deep.md", "island.md"]);
});

test("reserved top-level names are flagged once (they would be silently dropped)", () => {
  const dir = genome({
    "SKILL.md": "See [g](guide.md).",
    "guide.md": "# G\n",
    "eval/tasks.jsonl": "{}",
    "skill-building/build.py": "pass",
  });
  const r = checkReferences(dir);
  const reserved = r.broken.filter((b) => b.kind === "reserved-name").map((b) => b.file).sort();
  assert.deepEqual(reserved, ["eval", "skill-building"]);
  // nothing under a reserved root is ALSO reported as an orphan
  assert.equal(r.broken.some((b) => b.kind === "orphan"), false);
});

test("nested .git / node_modules are flagged at their segment", () => {
  const dir = genome({
    "SKILL.md": "See [g](sub/guide.md).",
    "sub/guide.md": "# G\n",
    "sub/node_modules/x.js": "x",
  });
  const reserved = checkReferences(dir).broken.filter((b) => b.kind === "reserved-name").map((b) => b.file);
  assert.deepEqual(reserved, ["sub/node_modules"]);
});

const FM = "---\nname: x\ndescription: d\n---\n";
const kinds = (files, opts) => checkReferences(genome(files), opts).broken.map((b) => b.kind);

test("prose and URLs are not pointers: sentence punctuation, my-skill/x, https://host/skill/x", () => {
  assert.deepEqual(kinds({ "SKILL.md": `${FM}Read ./skill/guide.md. Use your skill/experience.\nSee https://x.io/skill/docs.md and my-skill/a.md.\n`, "guide.md": "g" }), []);
  assert.deepEqual(kinds({ "SKILL.md": `${FM}Read ./skill/gone.md.\n` }), ["missing-skill-file"]);
});

test("files a reachable script uses are reachable; so are bare paths from the skill root", () => {
  assert.deepEqual(kinds({
    "SKILL.md": `${FM}Run \`python ./skill/solve.py\`; background in references/notes.md.\n`,
    "solve.py": "import helpers\nopen('table.json')\n", "helpers.py": "x = 1\n", "table.json": "{}", "references/notes.md": "n",
  }), []);
});

test("both anchor styles are accepted for a heading with punctuation", () => {
  for (const a of ["a--b", "a-b"]) assert.deepEqual(kinds({ "SKILL.md": `${FM}[g](guide.md#${a})\n`, "guide.md": "## A & B\n" }), []);
});

test("content that can only lose is caught: frontmatter, empty body, size, binary, staging paths, syntax", () => {
  assert.deepEqual(kinds({ "SKILL.md": "---\nname: x\ndescription: d\n\n# x\n" }), ["frontmatter"]);
  assert.deepEqual(kinds({ "SKILL.md": "---\nname: x\n---\nbody\n" }), ["frontmatter"]);
  assert.deepEqual(kinds({ "SKILL.md": FM }), ["empty-body"]);
  assert.deepEqual(kinds({ "SKILL.md": FM + "word ".repeat(13000) }), ["too-large"]);
  assert.deepEqual(kinds({ "SKILL.md": `${FM}See \`../evidence/current/t1-rep0.md\`.\n` }), ["container-path"]);
  assert.deepEqual(kinds({ "SKILL.md": `${FM}\`./skill/a.json\` \`./skill/b.mjs\`\n`, "a.json": "{,}", "b.mjs": "export const = 1;\n" }), ["syntax", "syntax"]);
  for (const b of checkReferences(genome({ "SKILL.md": FM })).broken) assert.match(describeProblem(b), /no instructions/);
});

test("skeletons and either JS module style parse; checking a script never runs it", () => {
  const flag = path.join(os.tmpdir(), `critic-ran-${process.pid}`);
  assert.deepEqual(kinds({
    "SKILL.md": `${FM}\`./skill/answer.template.json\` \`./skill/shape.json\` \`./skill/a.js\` \`./skill/b.js\` \`./skill/c.py\`\n`,
    "answer.template.json": "{ fill me }", "shape.json": '{"name": <the name>}',
    "a.js": `require("fs").writeFileSync(${JSON.stringify(flag)}, "x");\n`, "b.js": 'import fs from "node:fs";\n',
    "c.py": `open(${JSON.stringify(flag)}, "w")\n`,
  }), []);
  assert.ok(!fs.existsSync(flag));
});

test("a problem the parent already had is not the mutator's; a new one is", () => {
  const seed = { "SKILL.md": `${FM}Do it. See [v](voice.md).\n`, "LICENSE.txt": "MIT", "bad.json": "{,}" };
  const parentDir = genome(seed);
  assert.deepEqual(kinds({ ...seed, "SKILL.md": `${FM}Do it well. See [v](voice.md).\n` }, { parentDir }), []);
  assert.deepEqual(kinds({ ...seed, "extra.md": "e" }, { parentDir }), ["orphan"]);
});

test("every shipped seed skill passes on its own", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const seeds = [...fs.readdirSync(path.join(root, "skills")).map((d) => path.join(root, "skills", d)), path.join(root, "demo", "seed-skill-clean")];
  for (const d of seeds.filter((d) => fs.existsSync(path.join(d, "SKILL.md")))) {
    // eval/ and skill-building/ sit in the source folder only; a committed genome never has them
    assert.deepEqual(checkReferences(d).broken.filter((b) => b.kind !== "reserved-name"), [], d);
  }
});
