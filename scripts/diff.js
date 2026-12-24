// Which files differ between two genome trees, and a zero-dep unified diff over two genome trees — the briefing's "what did this attempt actually
// change" evidence. The change history used to carry only the mutator's self-reported {summary,
// reasoning}, so two semantically identical changes with different summaries could both be tried;
// the diff makes "do NOT repeat a REJECTED change" enforceable. Line-based LCS (files are small
// skill md/json), with guards for binary / oversized files.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_FILE_BYTES = 256 * 1024; // per-file guard — genomes are small text files
const MAX_LCS_CELLS = 4_000_000; // DP table guard (aLines × bLines)

function walkFiles(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, base, acc);
    else if (e.isFile()) acc.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return acc;
}

// Map of rel path -> content hash for a whole tree, so "what changed" can be asked before and after an
// agent has edited it in place.
export function treeDigest(dir) {
  return new Map(walkFiles(dir).map((rel) => [rel, crypto.createHash("sha1").update(fs.readFileSync(path.join(dir, rel))).digest("hex")]));
}

// Sorted rels added, removed or modified between two digests.
export function changedFiles(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((rel) => before.get(rel) !== after.get(rel)).sort();
}

function readText(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_FILE_BYTES) return null;
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8192).includes(0)) return null; // binary
  return buf.toString("utf-8");
}

// LCS line ops: [{ type: 'eq'|'del'|'add', line }]. Falls back to whole-file replace on huge inputs.
function lineOps(a, b) {
  if (a.length * b.length > MAX_LCS_CELLS) {
    return [...a.map((line) => ({ type: "del", line })), ...b.map((line) => ({ type: "add", line }))];
  }
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i:] vs b[j:]
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push({ type: "eq", line: a[i] }), i++, j++;
    else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) ops.push({ type: "del", line: a[i++] });
    else ops.push({ type: "add", line: b[j++] });
  }
  while (i < n) ops.push({ type: "del", line: a[i++] });
  while (j < m) ops.push({ type: "add", line: b[j++] });
  return ops;
}

// Map of rel path -> text for every text file of a tree.
export function treeTexts(dir) {
  return new Map(walkFiles(dir).map((rel) => [rel, readText(path.join(dir, rel))]).filter(([, text]) => text != null));
}

// Unified diff body of two texts (hunks with @@ headers, `context` lines of context). "" if equal.
export function unifiedDiff(aText, bText, { context = 2 } = {}) {
  if (aText === bText) return "";
  const ops = lineOps(aText.split("\n"), bText.split("\n"));

  // Group ops into hunks: runs of changes padded by up to `context` eq lines, merged when close.
  const hunks = [];
  let hunk = null;
  let aLine = 1;
  let bLine = 1;
  let trailing = 0; // eq lines currently held inside the open hunk
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op.type === "eq") {
      if (hunk) {
        if (trailing < context * 2) {
          hunk.lines.push(` ${op.line}`);
          hunk.aCount++;
          hunk.bCount++;
          trailing++;
        } else {
          // close the hunk, trimming the extra eq lines beyond `context`
          const drop = trailing - context;
          hunk.lines.length -= drop;
          hunk.aCount -= drop;
          hunk.bCount -= drop;
          hunks.push(hunk);
          hunk = null;
        }
      }
      aLine++;
      bLine++;
      continue;
    }
    if (!hunk) {
      // open a hunk with up to `context` eq lines of lead-in
      const lead = [];
      for (let k = idx - 1; k >= 0 && lead.length < context && ops[k].type === "eq"; k--) {
        lead.unshift(` ${ops[k].line}`);
      }
      hunk = { aStart: aLine - lead.length, bStart: bLine - lead.length, aCount: lead.length, bCount: lead.length, lines: lead };
    }
    trailing = 0;
    if (op.type === "del") {
      hunk.lines.push(`-${op.line}`);
      hunk.aCount++;
      aLine++;
    } else {
      hunk.lines.push(`+${op.line}`);
      hunk.bCount++;
      bLine++;
    }
  }
  if (hunk) {
    const drop = Math.max(0, trailing - context);
    hunk.lines.length -= drop;
    hunk.aCount -= drop;
    hunk.bCount -= drop;
    hunks.push(hunk);
  }

  const out = [];
  for (const h of hunks) {
    out.push(`@@ -${h.aStart},${h.aCount} +${h.bStart},${h.bCount} @@`);
    out.push(...h.lines);
  }
  return out.join("\n");
}

// Unified diff of two genome trees (every text file added/removed/changed), capped at `maxLines`
// output lines with a truncation notice. "" when the trees are identical or either dir is missing
// (a pruned genome store — the briefing then just shows no diff for that attempt).
export function diffGenomes(aDir, bDir, { maxLines = 80, context = 2 } = {}) {
  if (!fs.existsSync(aDir) || !fs.existsSync(bDir)) return "";
  const files = [...new Set([...walkFiles(aDir), ...walkFiles(bDir)])].sort();
  const out = [];
  for (const rel of files) {
    const aPath = path.join(aDir, rel);
    const bPath = path.join(bDir, rel);
    const inA = fs.existsSync(aPath);
    const inB = fs.existsSync(bPath);
    const aText = inA ? readText(aPath) : "";
    const bText = inB ? readText(bPath) : "";
    if (aText == null || bText == null) {
      if (!inA || !inB || fs.readFileSync(aPath).compare(fs.readFileSync(bPath)) !== 0) {
        out.push(`--- ${inA ? `a/${rel}` : "/dev/null"}`, `+++ ${inB ? `b/${rel}` : "/dev/null"}`, "(binary or oversized file changed)");
      }
      continue;
    }
    if (inA && inB && aText === bText) continue;
    const body = unifiedDiff(aText, bText, { context });
    if (!body) continue;
    out.push(`--- ${inA ? `a/${rel}` : "/dev/null"}`, `+++ ${inB ? `b/${rel}` : "/dev/null"}`, body);
  }
  const lines = out.join("\n").split("\n").filter((l, i, arr) => !(l === "" && i === arr.length - 1));
  if (!lines.length || (lines.length === 1 && lines[0] === "")) return "";
  if (lines.length > maxLines) return [...lines.slice(0, maxLines), `… (diff truncated at ${maxLines} lines)`].join("\n");
  return lines.join("\n");
}
