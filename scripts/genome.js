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
