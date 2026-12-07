// Deterministic structural checks — a cheap pre-evaluation guard (no LLM). Three passes over the
// candidate genome, all feeding the same { ok, broken } contract (kind tells them apart):
//
// 1. Reference integrity (the original check): parses every *.md and verifies the skill files it
//    points at exist, so a change that deletes a file but forgets to remove the pointer is rejected
//    before we spend on an evaluation. Two reference forms:
//      (a) `./skill/<path>` / `skill/<path>` mentions (the in-cell mount path) -> must resolve to
//          <genome>/<path>;
//      (b) markdown links [..](x.md[#anchor]) to a local .md -> must exist (and the #anchor match a
//          heading).
//    Absolute paths and `..` escapes are always broken. Runtime files the agent reads/writes at eval
//    time (original.csv, output/cleaned.csv) are NOT skill-prefixed, so they are never flagged.
//    Fenced code blocks (``` / ~~~) are SKIPPED: fences hold illustrative transcripts/templates, not
//    live pointers, and a false positive burns a critic retry (and can abandon the round). Inline
//    `code` spans are still checked — real skill references conventionally live there
//    (e.g. `./skill/rules.json`).
//
// 2. Reserved names (kind "reserved-name"): any path the snapshot would SILENTLY DROP (snapshot.js
//    skillExclude — top-level eval/ and skill-building/, .git/node_modules at any depth) is flagged,
//    because a mutator that writes content there would see it vanish from the committed genome with
//    no error.
//
// 3. Reachability (kind "orphan"): SKILL.md is the only file inlined into the eval prompt, so every
//    other file must be reachable from it through a CHAIN of references — SKILL.md -> guide.md ->
//    details.md is fine (edges are the two reference forms above, collected from any reachable .md;
//    non-.md files are leaves). An unreached file is invisible to the eval model: dead weight that
//    still bloats the genome. Markdown links to non-.md files count as reachability edges (when they
//    resolve inside the genome) even though pass 1 never flags them.

import fs from "node:fs";
import path from "node:path";
import { SNAPSHOT_EXCLUDE, skillExclude } from "./eval/snapshot.js";

function walkMd(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMd(full, base, acc);
    else if (e.isFile() && /\.md$/i.test(e.name)) acc.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return acc;
}

// Every file in the tree (forward-slash rels), including ones the snapshot would drop — pass 2
// needs to see those to flag them.
// Symbolic links (and Windows junctions, which Node reports as symlinks) are collected into `links`:
// hashTree never hashes them and commitGenome drops them, so a link would either vanish from the
// committed genome or point outside it.
function walkAll(dir, base = dir, acc = [], links = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (e.isSymbolicLink()) links.push(rel);
    else if (e.isDirectory()) walkAll(full, base, acc, links);
    else if (e.isFile()) acc.push(rel);
  }
  return acc;
}

// Drop fenced code blocks (``` or ~~~, any info string) so their contents are never scanned. An
// unclosed fence swallows the rest of the file — same as markdown renders it.
function stripFences(text) {
  const out = [];
  let fence = null; // the char (` or ~) of the open fence
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (m) {
      const ch = m[1][0];
      if (!fence) { fence = ch; continue; }
      if (ch === fence) { fence = null; continue; }
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

const slug = (t) => t.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s+/g, "-");

function headingSlugs(text) {
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.*)$/.exec(line.trim());
    if (m) out.add(slug(m[1].replace(/\s+#+\s*$/, ""))); // optional closing "##" sequence is not heading text
  }
  return out;
}

function insideGenome(genomeDir, p) {
  const abs = path.resolve(genomeDir, p);
  const rel = path.relative(genomeDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return abs;
}

// Scan ONE .md file: push its broken references onto `broken`, and return the set of absolute paths
// (files or directories, existing, inside the genome) it references — the reachability edges.
function collectRefs(genomeDir, rel, broken) {
  const text = stripFences(fs.readFileSync(path.join(genomeDir, rel), "utf-8"));
  const mdDir = path.dirname(path.join(genomeDir, rel));
  const targets = new Set();

  // `skill` must start a path word: "my-skill/x" or "subskill/x" is not a reference to the mount.
  for (const m of text.matchAll(/(?<![\w-])(?:\.\/)?skill\/([A-Za-z0-9._\-\/]+)/g)) {
    // A reference that ends a sentence ("see skill/rules.json.") captures the period — drop it.
    const sub = m[1].replace(/\.+$/, "");
    if (!sub) continue;
    if (sub.includes("..")) {
      broken.push({ file: rel, ref: m[0], kind: "escape" });
      continue;
    }
    const target = insideGenome(genomeDir, sub);
    if (!target || !fs.existsSync(target)) broken.push({ file: rel, ref: m[0], kind: "missing-skill-file" });
    else targets.add(target);
  }

  // Link targets: balanced one-level parens (file(1).md), an optional <...> wrapper, and an
  // optional trailing markdown "title" are all handled — the old /[^)]+/ capture broke on them.
  for (const m of text.matchAll(/\[[^\]]*\]\(((?:[^()]|\([^()]*\))*)\)/g)) {
    let tgt = m[1].trim().replace(/\s+"[^"]*"$/, "");
    const angle = /^<(.*)>$/.exec(tgt);
    if (angle) tgt = angle[1].trim();
    if (/^(https?:|mailto:|#)/i.test(tgt)) continue;
    let anchor = null;
    const hashAt = tgt.indexOf("#");
    if (hashAt >= 0) {
      anchor = tgt.slice(hashAt + 1);
      tgt = tgt.slice(0, hashAt);
    }
    // A `skill/`-prefixed target names the mount root (like form (a)), not a path relative to this .md.
    const fromRoot = /^(?:\.\/)?skill\//.test(tgt);
    tgt = tgt.replace(/^\.\//, "").replace(/^skill\//, "");
    if (!tgt) continue;
    const isMd = /\.md$/i.test(tgt);
    if (tgt.includes("..") || path.isAbsolute(tgt)) {
      if (isMd) broken.push({ file: rel, ref: m[1], kind: "escape" });
      continue;
    }
    const within = insideGenome(genomeDir, path.relative(genomeDir, path.resolve(fromRoot ? genomeDir : mdDir, tgt)));
    if (!isMd) {
      // Non-.md link targets are never FLAGGED (they may be runtime files that only exist in a cell),
      // but one that resolves to a real bundled file still counts as a reference for reachability.
      if (within && fs.existsSync(within)) targets.add(within);
      continue;
    }
    if (!within || !fs.existsSync(within)) {
      broken.push({ file: rel, ref: m[1], kind: "missing-doc" });
      continue;
    }
    targets.add(within);
    if (anchor) {
      // Fences stripped here too, so a `# comment` inside a code block never passes as a heading.
      const slugs = headingSlugs(stripFences(fs.readFileSync(within, "utf-8")));
      if (!slugs.has(slug(anchor))) broken.push({ file: rel, ref: m[1], kind: "missing-anchor" });
    }
  }
  return targets;
}

// Returns { ok, broken: [{file, ref, kind}] }.
export function checkReferences(genomeDir) {
  const broken = [];

  // Pass 1 — reference integrity, collecting the reachability edges as a byproduct.
  const targetsByMd = new Map(); // lowercased fwd-slash rel -> Set<abs target>
  for (const rel of walkMd(genomeDir)) {
    targetsByMd.set(rel.toLowerCase(), collectRefs(genomeDir, rel, broken));
  }

  // Pass 2 — reserved names: anything skillExclude would silently drop from the committed snapshot.
  // Flag the offending ROOT (eval/, skill-building/, or the .git/node_modules segment) once, not
  // every file under it.
  const links = [];
  const allFiles = walkAll(genomeDir, genomeDir, [], links);
  for (const l of links) broken.push({ file: l, ref: l, kind: "symlink" });
  const kept = [];
  const reserved = new Set();
  for (const rel of allFiles) {
    const parts = rel.split("/");
    if (!skillExclude(parts)) {
      kept.push(rel);
      continue;
    }
    if (SNAPSHOT_EXCLUDE.has(parts[0])) reserved.add(parts[0]);
    else {
      const i = parts.findIndex((p) => p === ".git" || p === "node_modules");
      reserved.add(parts.slice(0, i + 1).join("/"));
    }
  }
  for (const off of reserved) broken.push({ file: off, ref: off, kind: "reserved-name" });

  // Pass 3 — reachability from SKILL.md over the collected edges. A reference that resolves to a
  // directory marks its whole subtree reachable. Case-insensitive keys (Windows filesystems).
  const byLower = new Map(kept.map((r) => [r.toLowerCase(), r]));
  if (byLower.has("skill.md")) {
    const reachable = new Set(["skill.md"]);
    const queue = ["skill.md"];
    while (queue.length) {
      const cur = queue.shift();
      for (const abs of targetsByMd.get(cur) ?? []) {
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        const relT = path.relative(genomeDir, abs).split(path.sep).join("/").toLowerCase();
        const rels = stat.isDirectory()
          ? kept.map((k) => k.toLowerCase()).filter((k) => k.startsWith(relT.replace(/\/+$/, "") + "/"))
          : [relT];
        for (const low of rels) {
          if (!byLower.has(low) || reachable.has(low)) continue;
          reachable.add(low);
          if (targetsByMd.has(low)) queue.push(low);
        }
      }
    }
    for (const rel of kept) {
      if (!reachable.has(rel.toLowerCase())) broken.push({ file: rel, ref: rel, kind: "orphan" });
    }
  }

  return { ok: broken.length === 0, broken };
}
