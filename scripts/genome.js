// Content-addressed, immutable genome store. A genome is a skill folder WITHOUT its eval/ (the suite
// is supplied separately to the evaluator). commitGenome snapshots a skill folder, hashes it with the
// SAME hashTree the evaluator uses (now a single source — ./eval/snapshot.js, no more skill-eval
// replica), and publishes it under <DATA_DIR>/genomes/<hash>/.
//
// Invariant: hashTree(genomeDir(hash)) === hash === the skillHash evaluate() records for that genome.
// The snapshot drops eval/, skill-building/, .git, node_modules (snapshot.js skillExclude); we apply
// the SAME exclude when copying into the store, so the published genome is already that snapshot →
// the hashes match (dedup + the loop's resume rely on this).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { hashTree, skillExclude } from "./eval/snapshot.js";
import { splitFrontmatter, frontmatterName } from "./eval/prompts.js";
import { GENOMES_DIR } from "./config.js";

export { GENOMES_DIR };

const excluded = (parts) => skillExclude(parts);

function copyClean(src, dst) {
  const root = path.resolve(src);
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (s) => {
      const rel = path.relative(root, path.resolve(s));
      if (!rel) return true;
      return !excluded(rel.split(path.sep));
    },
  });
}

function rmBestEffort(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* locked / gone — a leftover .tmp dir is harmless */
  }
}

export function genomeDir(hash) {
  return path.join(GENOMES_DIR, hash);
}

export function genomeExists(hash) {
  return fs.existsSync(path.join(genomeDir(hash), "SKILL.md"));
}

// Snapshot a skill folder, content-address it, and publish (dedup). Returns { hash, dir, deduped }.
export function commitGenome(srcSkillDir) {
  if (!fs.existsSync(path.join(srcSkillDir, "SKILL.md"))) {
    throw new Error(`commitGenome: no SKILL.md in ${srcSkillDir} (not a skill folder)`);
  }
  fs.mkdirSync(GENOMES_DIR, { recursive: true });
  const tmp = path.join(GENOMES_DIR, `.tmp-${crypto.randomBytes(8).toString("hex")}`);
  try {
    copyClean(srcSkillDir, tmp); // drops eval/, skill-building/, .git, node_modules — same as a snapshot
    const hash = hashTree(tmp);
    const dest = genomeDir(hash);
    if (fs.existsSync(dest)) {
      rmBestEffort(tmp); // known genome — immutable, keep the published copy
      return { hash, dir: dest, deduped: true };
    }
    fs.renameSync(tmp, dest); // atomic publish; serial loop -> no claim race
    return { hash, dir: dest, deduped: false };
  } catch (err) {
    rmBestEffort(tmp);
    throw err;
  }
}

// Put the parent's frontmatter back on an edited skill. The evaluator strips frontmatter, so a mutated
// name/description is never measured: it would ship unvetted, change when the skill triggers in real use,
// and make two identical skills hash differently. In the authoring round (`authored`: the parent is the
// --scratch stub) the description is the mutator's to write, and only the name is kept.
export function restoreFrontmatter(candidateDir, parentDir, { authored = false } = {}) {
  const file = path.join(candidateDir, "SKILL.md");
  const text = fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
  const parentText = fs.readFileSync(path.join(parentDir, "SKILL.md"), "utf-8").replace(/^\uFEFF/, "");
  const parent = splitFrontmatter(parentText);
  const own = splitFrontmatter(text);
  // An unclosed block can't be told from the body; the critic reports it.
  if (!parent.fm || (!own.fm && /^---\r?\n/.test(text))) return;
  let head = parentText.slice(0, parentText.length - parent.body.length);
  if (authored && own.fm) {
    const name = frontmatterName(parent.fm, null);
    const fm = !name ? own.fm : /^name:/m.test(own.fm) ? own.fm.replace(/^name:.*$/m, () => `name: ${name}`) : `name: ${name}\n${own.fm}`;
    head = `---\n${fm}\n---\n`;
  }
  const next = (head.endsWith("\n") ? head : `${head}\n`) + own.body;
  if (next !== text) fs.writeFileSync(file, next);
}

// The --scratch seed: a frontmatter-only SKILL.md (empty body — the eval prompt embeds only the
// body, so the solver gets the bare task). Deterministic on purpose: content depends on nothing
// but the skill NAME, so re-committing from the source skill dir OR from the published stub
// genome itself (the "Add rounds" replay swaps skillDir for genomes/<seed hash>) reproduces the
// same bytes → the same hash → the same run id.
export const SCRATCH_DESCRIPTION = "(empty — to be authored by the mutation loop)";

export function scratchSeedContent(name) {
  return `---\nname: ${name}\ndescription: ${SCRATCH_DESCRIPTION}\n---\n`;
}

// Commit the scratch stub for a skill dir. The name comes from the dir's SKILL.md frontmatter
// (falling back to the dir basename) — the dir's body/references are deliberately NOT copied;
// only its identity rides along. Returns { hash, dir, deduped } like commitGenome.
export function commitScratchSeed(srcSkillDir) {
  let name = path.basename(srcSkillDir);
  try {
    const text = fs.readFileSync(path.join(srcSkillDir, "SKILL.md"), "utf-8");
    name = frontmatterName(splitFrontmatter(text).fm, name);
  } catch {
    /* a dir without SKILL.md (goal.md only) is fine for scratch — basename names the stub */
  }
  fs.mkdirSync(GENOMES_DIR, { recursive: true });
  const tmp = path.join(GENOMES_DIR, `.tmp-scratch-${crypto.randomBytes(8).toString("hex")}`);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, "SKILL.md"), scratchSeedContent(name));
    return commitGenome(tmp);
  } finally {
    rmBestEffort(tmp);
  }
}
