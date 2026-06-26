// ─── SURGICAL EXTRACT from skill-eval — PARITY LINCHPIN ─────────────────────────────────────────
// upstream: skill-eval/scripts/session.js @ f5fa677 (2026-06-15). Provenance: SURGICAL EXTRACT.
// We carve out ONLY the content-hashing + tree-copy + skill-snapshot-exclude primitives, leaving
// behind all of session.js's regime/control/baseline/immutable-session/DB machinery. The functions
// below (`hashTree`, `walkFiles`, `copyTree`, `skillExclude`, `SNAPSHOT_EXCLUDE`) are byte-for-byte
// the upstream implementations — they MUST stay identical so a genome hashed here equals the
// skill_hash skill-eval would record. Genome-hash parity (design §11) rides entirely on this file;
// on re-sync, diff these functions against session.js by hand. Do NOT "improve" them.
// ────────────────────────────────────────────────────────────────────────────────────────────────

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// Excluded from the skill snapshot + hash: the eval harness holds the truth/answer key (must never
// reach a skill cell), and these are non-shipping scaffolding. (Upstream: session.js SNAPSHOT_EXCLUDE.)
export const SNAPSHOT_EXCLUDE = new Set(["eval", "skill-building", ".git", "node_modules"]);

// Exclude predicate over a relative path's segments. (Upstream: session.js `skillExclude`.)
export const skillExclude = (parts) =>
  SNAPSHOT_EXCLUDE.has(parts[0]) || parts.some((p) => p === ".git" || p === "node_modules");

// Copy a tree, dropping any path for which `shouldExclude(relParts)` is true. (Upstream: copyTree.)
export function copyTree(src, dest, shouldExclude = () => false) {
  const root = path.resolve(src);
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (s) => {
      const rel = path.relative(root, path.resolve(s));
      if (!rel) return true;
      return !shouldExclude(rel.split(path.sep));
    },
  });
}

// (Upstream: session.js `walkFiles`.) Relative paths use forward slashes — stable across platforms.
export function walkFiles(dir, base = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, acc);
    else if (entry.isFile()) acc.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return acc;
}

// Content hash of a directory tree: sorted relpath + bytes. Stable across platforms. (Upstream:
// session.js `hashTree` — the mutation seam: genome hash == this == skill-eval's skill_hash.)
export function hashTree(dir) {
  const h = crypto.createHash("sha256");
  for (const rel of walkFiles(dir).sort()) {
    h.update(rel);
    h.update("\0");
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}
