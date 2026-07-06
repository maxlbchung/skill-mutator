// Deterministic reference-integrity check — a cheap pre-evaluation guard (no LLM). Parses every *.md
// in the candidate genome and verifies the skill files it points at exist, so a change that deletes a
// file but forgets to remove the pointer is rejected before we spend on an evaluation. Two reference
// forms:
//   (a) `./skill/<path>` / `skill/<path>` mentions (the in-cell mount path) -> must resolve to
//       <genome>/<path>;
//   (b) markdown links [..](x.md[#anchor]) to a local .md -> must exist (and the #anchor match a
//       heading).
// Absolute paths and `..` escapes are always broken. Runtime files the agent reads/writes at eval
// time (original.csv, output/cleaned.csv) are NOT skill-prefixed, so they are never flagged.
// Fenced code blocks (``` / ~~~) are SKIPPED: fences hold illustrative transcripts/templates, not
// live pointers, and a false positive burns a critic retry (and can abandon the round). Inline
// `code` spans are still checked — real skill references conventionally live there
// (e.g. `./skill/rules.json`).

import fs from "node:fs";
import path from "node:path";

function walkMd(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMd(full, base, acc);
    else if (e.isFile() && /\.md$/i.test(e.name)) acc.push(path.relative(base, full).split(path.sep).join("/"));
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
    if (m) out.add(slug(m[1]));
  }
  return out;
}

function insideGenome(genomeDir, p) {
  const abs = path.resolve(genomeDir, p);
  const rel = path.relative(genomeDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return abs;
}

// Returns { ok, broken: [{file, ref, kind}] }.
export function checkReferences(genomeDir) {
  const broken = [];
  for (const rel of walkMd(genomeDir)) {
    const text = stripFences(fs.readFileSync(path.join(genomeDir, rel), "utf-8"));
    const mdDir = path.dirname(path.join(genomeDir, rel));

    for (const m of text.matchAll(/(?:\.\/)?skill\/([A-Za-z0-9._\-\/]+)/g)) {
      const sub = m[1];
      if (sub.includes("..")) {
        broken.push({ file: rel, ref: m[0], kind: "escape" });
        continue;
      }
      const target = insideGenome(genomeDir, sub);
      if (!target || !fs.existsSync(target)) broken.push({ file: rel, ref: m[0], kind: "missing-skill-file" });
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
      tgt = tgt.replace(/^\.\//, "").replace(/^skill\//, "");
      if (!tgt || !/\.md$/i.test(tgt)) continue;
      if (tgt.includes("..") || path.isAbsolute(tgt)) {
        broken.push({ file: rel, ref: m[1], kind: "escape" });
        continue;
      }
      const within = insideGenome(genomeDir, path.relative(genomeDir, path.resolve(mdDir, tgt)));
      if (!within || !fs.existsSync(within)) {
        broken.push({ file: rel, ref: m[1], kind: "missing-doc" });
        continue;
      }
      if (anchor) {
        // Fences stripped here too, so a `# comment` inside a code block never passes as a heading.
        const slugs = headingSlugs(stripFences(fs.readFileSync(within, "utf-8")));
        if (!slugs.has(slug(anchor))) broken.push({ file: rel, ref: m[1], kind: "missing-anchor" });
      }
    }
  }
  return { ok: broken.length === 0, broken };
}
