// The --scratch seed (loop.js): a deterministic frontmatter-only stub committed as the run's
// starting genome. Guards the properties the feature leans on:
//   - determinism/dedup: same source → byte-identical stub → same hash (resume lands on the run),
//   - replay idempotence: re-committing FROM the published stub genome (the "Add rounds" path,
//     additiveSpec swaps skillDir for genomes/<seed hash>) reproduces the same hash,
//   - name resolution: SKILL.md frontmatter name wins, dir basename is the fallback, and a dir
//     with no SKILL.md at all is allowed (goal.md-only scratch seeds),
//   - the stub's body is EMPTY, so the assembled skill prompt differs from control only by the
//     ./skill/ pointer block — round 0 is the no-skill baseline in all but mechanics.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Env seams must be set BEFORE the modules bake them in at import (config.js GENOMES_DIR).
process.env.SKILL_EVAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-test-"));

const { commitScratchSeed, scratchSeedContent, genomeDir } = await import("../scripts/genome.js");
const { hashTree } = await import("../scripts/eval/snapshot.js");
const { skillBody, assemblePrompts } = await import("../scripts/eval/prompts.js");

const tmpSkill = (name, content) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `scratch-src-${name}-`));
  if (content != null) fs.writeFileSync(path.join(dir, "SKILL.md"), content);
  return dir;
};

test("commitScratchSeed is deterministic and dedups on the second commit", () => {
  const src = tmpSkill("a", "---\nname: my-skill\ndescription: something rich\n---\n\n# my-skill\n\n## Method\n\n1. lots of prose\n");
  const first = commitScratchSeed(src);
  const second = commitScratchSeed(src);
  assert.equal(first.hash, second.hash);
  assert.equal(second.deduped, true);
  assert.equal(hashTree(genomeDir(first.hash)), first.hash, "store invariant holds for the stub");
});

test("re-committing FROM the published stub genome reproduces the hash (Add rounds replay)", () => {
  const src = tmpSkill("b", "---\nname: replay-skill\ndescription: original description\n---\n\nbody text\n");
  const { hash } = commitScratchSeed(src);
  const replay = commitScratchSeed(genomeDir(hash)); // additiveSpec swaps skillDir for this dir
  assert.equal(replay.hash, hash);
});

test("stub name: frontmatter wins over basename; basename is the no-SKILL.md fallback", () => {
  const named = tmpSkill("c", "---\nname: fm-name\n---\nbody\n");
  const { hash: h1 } = commitScratchSeed(named);
  assert.match(fs.readFileSync(path.join(genomeDir(h1), "SKILL.md"), "utf-8"), /^name: fm-name$/m);

  const bare = tmpSkill("d", null); // no SKILL.md at all (e.g. only skill-building/goal.md)
  const { hash: h2 } = commitScratchSeed(bare);
  assert.match(fs.readFileSync(path.join(genomeDir(h2), "SKILL.md"), "utf-8"), new RegExp(`^name: ${path.basename(bare)}$`, "m"));
});

test("the stub body is empty and its skill prompt is control + only the ./skill/ pointer block", () => {
  const src = tmpSkill("e", "---\nname: prompt-skill\n---\n\n# prompt-skill\n\n1. real content the stub must NOT carry\n");
  const { hash } = commitScratchSeed(src);
  const stubDir = genomeDir(hash);
  assert.equal(skillBody(stubDir), "", "frontmatter-only: the eval model gets no skill text");
  assert.ok(!fs.readFileSync(path.join(stubDir, "SKILL.md"), "utf-8").includes("real content"));

  const evalSpec = { prompt: "Do the task.", inputs: [], required: [], elements: [] };
  const { skill, control } = assemblePrompts({ skillDir: stubDir, evalSpec });
  assert.ok(skill.endsWith(control), "skill prompt = pointer block + the exact control prompt");
  assert.ok(skill.length - control.length < 200, "the only difference is the small ./skill/ pointer block");
});

test("scratchSeedContent depends on nothing but the name", () => {
  assert.equal(scratchSeedContent("x"), scratchSeedContent("x"));
  assert.notEqual(scratchSeedContent("x"), scratchSeedContent("y"));
});
