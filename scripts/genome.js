// Content-addressed, immutable genome store. A genome is a skill folder WITHOUT its eval/ (the suite
// is supplied separately when we drive skill-eval). commitGenome snapshots a skill folder, hashes it
// with skill-eval's hashTree, and publishes it under <DATA_DIR>/genomes/<hash>/.
//
// Invariant: hashTree(genomeDir(hash)) === hash === the skill_hash skill-eval's prepareSession will
// record for that genome. prepareSession snapshots a skill folder dropping eval/, skill-building/,
// .git, node_modules; we apply the SAME exclude when copying into the store, so the published genome
// is already that snapshot -> the hashes match (dedup + the loop's resume rely on this).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { hashTree, DATA_DIR } from "./skill-eval.js";

export const GENOMES_DIR = path.join(DATA_DIR, "genomes");

// Mirror of skill-eval/scripts/session.js SNAPSHOT_EXCLUDE — keep in sync. (Replicated rather than
// imported because skill-eval keeps it module-private; it is a stable, tiny set.)
const SNAPSHOT_EXCLUDE = new Set(["eval", "skill-building", ".git", "node_modules"]);
const excluded = (parts) => SNAPSHOT_EXCLUDE.has(parts[0]) || parts.some((p) => p === ".git" || p === "node_modules");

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
    copyClean(srcSkillDir, tmp); // drops eval/, skill-building/, .git, node_modules — same as a session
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
