// Regression tests for the mutate/critic/genome audit fixes. Pure and spend-free: temp dirs, a stub
// launcher, and a node stand-in for `claude` (never the real CLI).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// Env before import: genome.js freezes GENOMES_DIR from SKILL_EVAL_DATA_DIR at module load.
const DATA = tmp("audit-mutate-data-");
process.env.SKILL_EVAL_DATA_DIR = DATA;
const { checkReferences } = await import("../scripts/critic.js");
const { commitGenome } = await import("../scripts/genome.js");
const { hashTree } = await import("../scripts/eval/snapshot.js");
const { mutate } = await import("../scripts/mutate.js");
const { loadConfig } = await import("../scripts/config.js");

function genome(files) {
  const dir = tmp("audit-critic-");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function canSymlink() {
  const d = tmp("audit-ln-");
  try { fs.symlinkSync(path.join(d, "x"), path.join(d, "y")); return true; } catch { return false; }
}

// ---- critic ------------------------------------------------------------------------------------

test("critic: a skill/ reference ending a sentence is not broken by the trailing period", () => {
  const dir = genome({ "SKILL.md": "Read the rules in skill/rules.json.\n", "rules.json": "[]" });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("critic: 'my-skill/x' / 'subskill/x' are not mount references", () => {
  const dir = genome({ "SKILL.md": "Unlike the my-skill/foo layout or subskill/bar, this is flat.\n" });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("critic: a skill/-prefixed markdown link in a nested .md resolves from the genome root", () => {
  const dir = genome({
    "SKILL.md": "See [guide](./skill/sub/a.md).\n",
    "sub/a.md": "# A\nAlso [b](./skill/b.md) and [c](skill/b.md).\n",
    "b.md": "# B\n",
  });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
  // A plain relative link in the nested file still resolves relative to that file.
  const bad = genome({ "SKILL.md": "See [guide](sub/a.md).\n", "sub/a.md": "# A\n[b](b.md)\n", "b.md": "# B\n" });
  assert.ok(checkReferences(bad).broken.some((b) => b.kind === "missing-doc" && b.file === "sub/a.md"));
});

test("critic: an anchor to a heading with a closing '##' sequence resolves", () => {
  const dir = genome({ "SKILL.md": "See [x](guide.md#rule-list).\n", "guide.md": "## Rule list ##\n" });
  assert.deepEqual(checkReferences(dir), { ok: true, broken: [] });
});

test("critic: symlinks inside the genome are flagged", { skip: !canSymlink() }, () => {
  const outside = genome({ "secret.txt": "x" });
  const dir = genome({ "SKILL.md": "Read `./skill/s.txt`.\n" });
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "s.txt"));
  const r = checkReferences(dir);
  assert.equal(r.ok, false);
  assert.deepEqual(r.broken.filter((b) => b.kind === "symlink").map((b) => b.file), ["s.txt"]);
});

// ---- genome store ------------------------------------------------------------------------------

test("commitGenome drops symlinks so the published genome is exactly what was hashed", { skip: !canSymlink() }, () => {
  const outside = genome({ "secret.txt": "outside bytes" });
  const src = genome({ "SKILL.md": "---\nname: s\n---\nbody\n" });
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(src, "s.txt"));
  fs.symlinkSync(outside, path.join(src, "ext"));
  const plain = genome({ "SKILL.md": "---\nname: s\n---\nbody\n" });
  const r = commitGenome(src);
  assert.equal(hashTree(r.dir), r.hash);
  assert.equal(r.hash, hashTree(plain), "hash unchanged vs the link-free tree");
  assert.deepEqual(fs.readdirSync(r.dir).sort(), ["SKILL.md"]);
});

test("commitGenome refuses a SKILL.md that is only a symlink", { skip: !canSymlink() }, () => {
  const outside = genome({ "SKILL.md": "---\nname: s\n---\n" });
  const src = tmp("audit-src-");
  fs.symlinkSync(path.join(outside, "SKILL.md"), path.join(src, "SKILL.md"));
  assert.throws(() => commitGenome(src), /not a regular file/);
});

// ---- mutate staged-path guard -----------------------------------------------------------------

test("mutate: staged specs can never land in skill/ via './skill', 'Skill' or 'skill.'", async () => {
  const root = tmp("audit-mutate-");
  const base = genome({ "SKILL.md": "# base\n" });
  const container = path.join(root, "round-1");
  const launcher = { async run() { return { code: 0, stdout: '{"summary":"s","reasoning":"r"}\n', stderr: "", timedOut: false }; } };
  await mutate(base, container, {
    launcher,
    staged: [
      { rel: "./skill/evil1.md", content: "x" },
      { rel: "Skill/evil2.md", content: "x" },
      { rel: "skill./evil3.md", content: "x" },
      { rel: "./history/ledger.md", content: "ok" },
    ],
  });
  assert.deepEqual(fs.readdirSync(path.join(container, "skill")).sort(), ["SKILL.md"]);
  assert.equal(fs.readFileSync(path.join(container, "history", "ledger.md"), "utf-8"), "ok");
  // Dropped outright (not merely written beside skill/ on a case-sensitive filesystem).
  assert.ok(!fs.existsSync(path.join(container, "Skill", "evil2.md")));
  assert.ok(!fs.existsSync(path.join(container, "skill.", "evil3.md")));
});

// ---- config validation ------------------------------------------------------------------------

test("loadConfig rejects a negative / non-numeric per-model input rate", () => {
  const dir = tmp("audit-cfg-");
  const p = path.join(dir, "config.json");
  const weights = { input: 1, cacheCreation: 1.25, cacheRead: 0.1, output: 5 };
  fs.writeFileSync(p, JSON.stringify({ pricing: { weights, inputPerMTok: { m: -1 } } }));
  assert.throws(() => loadConfig(p), /inputPerMTok\["m"\]/);
  fs.writeFileSync(p, JSON.stringify({ pricing: { weights, inputPerMTok: { m: "3" } } }));
  assert.throws(() => loadConfig(p), /inputPerMTok\["m"\]/);
  fs.writeFileSync(p, JSON.stringify({ pricing: { weights, inputPerMTok: { m: 3 } } }));
  assert.equal(loadConfig(p).pricing.inputPerMTok.m, 3);
  assert.doesNotThrow(() => loadConfig(path.join(ROOT, "config.json")));
});

// ---- claude-mutator stream decoding -----------------------------------------------------------

test("claude-mutator decodes a multi-byte character split across stdout chunks", () => {
  const dir = tmp("audit-agent-");
  const out = path.join(dir, "skill");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "SKILL.md"), "# s\n");
  // Stand-in `claude`: emits a result event whose UTF-8 bytes are split mid-character across two
  // writes with a pause between them, so the parent sees two separate 'data' chunks.
  const stub = path.join(dir, "stub-claude.mjs");
  fs.writeFileSync(stub, `
    process.stdin.resume(); process.stdin.on("end", () => {
      const line = JSON.stringify({ type: "result", result: JSON.stringify({ summary: "café — ✓", reasoning: "r" }) }) + "\\n";
      const buf = Buffer.from(line, "utf8");
      const cut = buf.indexOf(Buffer.from("é", "utf8")) + 1; // inside the 2-byte é
      process.stdout.write(buf.subarray(0, cut), () => setTimeout(() => process.stdout.write(buf.subarray(cut)), 100));
    });
  `);
  const r = spawnSync(process.execPath, [path.join(ROOT, "agents", "claude-mutator.mjs"), "mutate", "--out", out, "--log", path.join(dir, "mutate.log")], {
    encoding: "utf-8",
    env: { ...process.env, SKILL_EVAL_REAL_CLAUDE_BIN: stub, SKILL_EVAL_AUTHORING_SKILL: path.join(dir, "none.md") },
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr);
  const last = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  assert.equal(last.summary, "café — ✓");
});
