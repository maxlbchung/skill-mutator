// Deterministic structural checks — a cheap pre-evaluation guard (no LLM). Four passes over the
// candidate genome, all feeding the same { ok, broken } contract (kind tells them apart; describeProblem
// turns one into the instruction the mutator gets on a fix-retry). A false positive costs a paid retry and
// can lose the round, so every rule prefers missing a problem to inventing one:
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
//    (e.g. `./skill/rules.json`). A `skill/` that is part of a longer path or URL (my-skill/x,
//    https://host/skill/x) is never flagged.
//
// 2. Reserved names (kind "reserved-name"): any path the snapshot would SILENTLY DROP (snapshot.js
//    skillExclude — top-level eval/ and skill-building/, .git/node_modules at any depth) is flagged,
//    because a mutator that writes content there would see it vanish from the committed genome with
//    no error.
//
// 3. Reachability (kind "orphan"): SKILL.md is the only file inlined into the eval prompt, so every
//    other file must be reachable from it through a CHAIN of references — SKILL.md -> guide.md ->
//    details.md is fine (edges are the two reference forms above, collected from any reachable .md;
//    and from a reachable script or data file to the files it names or imports). An unreached file is
//    invisible to the eval model: dead weight that still bloats the genome. Markdown links to non-.md
//    files count as reachability edges (when they resolve inside the genome) even though pass 1 never
//    flags them.
//
// 4. Content (kinds "frontmatter", "empty-body", "too-large", "binary", "container-path", "syntax"): a
//    skill that could only be evaluated to a loss — unparsable frontmatter, no instructions, a prompt of
//    absurd size, a pointer to the mutator's own staging area, a script or JSON file that does not parse.
//    Scripts are parsed, never run.
//
// A problem the parent genome already had is not reported (opts.parentDir). Real skills ship licences,
// bare-path pointers and assets these rules would flag, and a round must not be lost over what the user's
// seed came with.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SNAPSHOT_EXCLUDE, skillExclude } from "./eval/snapshot.js";
import { frontmatterDescription, splitFrontmatter } from "./eval/prompts.js";

// Sanity limits, not style advice (the guide covers that): the body is in every prompt of every task.
const MAX_BODY_CHARS = 60_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TREE_BYTES = 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 1024;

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
function walkAll(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkAll(full, base, acc);
    else if (e.isFile()) acc.push(path.relative(base, full).split(path.sep).join("/"));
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

// Renderers disagree on "A & B": GitHub gives a--b, others collapse to a-b. Accept both.
function slugs(t) {
  const base = t.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "");
  return [base.replace(/\s/g, "-"), base.replace(/\s+/g, "-").replace(/-+/g, "-")];
}

function headingSlugs(text) {
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.*?)(?:\s+#+)?$/.exec(line.trim());
    if (!m) continue;
    for (const s of slugs(m[1])) {
      let n = 0; // a repeated heading is anchored as x, x-1, x-2, …
      while (out.has(n ? `${s}-${n}` : s)) n++;
      out.add(n ? `${s}-${n}` : s);
    }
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
function collectRefs(genomeDir, rel, files, broken) {
  const text = stripFences(fs.readFileSync(path.join(genomeDir, rel), "utf-8"));
  const mdDir = path.dirname(path.join(genomeDir, rel));
  const targets = new Set();

  for (const m of text.matchAll(/(?:\.\/)?skill\/([A-Za-z0-9._\-\/]*)/g)) {
    const at = m.index + m[0].length - m[1].length;
    // The path as written: a real file it starts with (names may hold spaces or parens the pattern stops
    // at), else the matched run without sentence punctuation. Nothing left = a placeholder (./skill/<path>).
    const real = files.filter((f) => text.startsWith(f, at)).sort((x, y) => y.length - x.length)[0];
    const sub = real ?? m[1].replace(/\.+$/, "");
    if (!sub) continue;
    // Only a `skill/` that starts a path is a pointer into the skill; inside a longer path or a URL it can
    // still wire a file in, but it is never broken.
    const pointer = !/[\w.\-\/]/.test(text[m.index - 1] ?? "");
    if (sub.includes("..")) {
      if (pointer) broken.push({ file: rel, ref: m[0], kind: "escape" });
      continue;
    }
    const target = insideGenome(genomeDir, sub);
    if (target && fs.existsSync(target)) targets.add(target);
    // "your skill/experience" is prose; a pointer has a `./`, a file extension or a further path segment.
    else if (pointer && (m[0].startsWith("./") || /[./]/.test(sub))) broken.push({ file: rel, ref: m[0].replace(/\.+$/, ""), kind: "missing-skill-file" });
  }

  // A bare path from the skill root (`references/a.md`): the prompt names the base directory, so the solver
  // can follow it. It counts as an edge; it is never reported as broken, since runtime files look the same.
  for (const f of files) {
    for (let i = text.indexOf(f); i >= 0; i = text.indexOf(f, i + 1)) {
      if (/[\w.\-\/]/.test(text[i - 1] ?? "") || /[\w\-\/]/.test(text[i + f.length] ?? "")) continue;
      targets.add(path.join(genomeDir, f));
      break;
    }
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
    const fromRoot = /^(?:\.\/)?skill\//.test(tgt); // the mount path, whatever directory this .md is in
    tgt = tgt.replace(/^\.\//, "").replace(/^skill\//, "");
    if (!tgt) continue;
    const isMd = /\.md$/i.test(tgt);
    // `../guide/x.md` from references/ is an ordinary link; only one that leaves the skill is an escape.
    const within = path.isAbsolute(tgt) ? null : insideGenome(genomeDir, path.relative(genomeDir, path.resolve(fromRoot ? genomeDir : mdDir, tgt)));
    if (path.isAbsolute(tgt) || (tgt.includes("..") && !within)) {
      if (isMd) broken.push({ file: rel, ref: m[1], kind: "escape" });
      continue;
    }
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
      const headings = headingSlugs(stripFences(fs.readFileSync(within, "utf-8")));
      let wanted = anchor;
      try { wanted = decodeURIComponent(anchor); } catch {}
      if (!slugs(wanted).some((x) => headings.has(x))) broken.push({ file: rel, ref: m[1], kind: "missing-anchor" });
    }
  }
  return targets;
}

// Does this script or data file use `rel`? By file name, by module name in an import, or by naming the
// directory it sits in.
function mentions(text, rel) {
  const base = path.posix.basename(rel);
  if (text.includes(base)) return true;
  const stem = base.replace(/\.(py|[cm]?js|ts|sh)$/i, "");
  if (stem !== base && new RegExp(`\\b(?:import|from|require|source)\\b[^\\n]*\\b${stem.replace(/[^\w]/g, "\\$&")}\\b`).test(text)) return true;
  return rel.split("/").slice(0, -1).some((dir) => new RegExp(`["'\`/]${dir.replace(/[^\w]/g, "\\$&")}["'\`/]`).test(text));
}

// null = not text (or too big to be worth reading).
function readText(file) {
  if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
  const buf = fs.readFileSync(file);
  return buf.includes(0) ? null : buf.toString("utf-8").replace(/^\uFEFF/, "");
}

// Parse a script without running it. null = fine, or no way to tell here.
let pythonCmd; // resolved once: the first interpreter that answers, or null
function syntaxError(rel, text) {
  // A copy-then-fill skeleton is meant not to parse.
  if (/template|skeleton|stub/i.test(rel) || /\{\{|\}\}/.test(text)) return null;
  const firstLine = (t) => String(t).trim().split(/\r?\n/)[0].slice(0, 200);
  if (/\.json$/i.test(rel)) {
    if (/<[a-z][^<>"]*>|\.\.\.|^\s*\/[/*]/im.test(text)) return null; // placeholders or comments: illustrative
    try { JSON.parse(text); return null; } catch (e) { return firstLine(e.message); }
  }
  if (/\.py$/i.test(rel)) {
    const code = "import ast,sys\ntry: ast.parse(sys.stdin.buffer.read()); print('PARSED')\nexcept (SyntaxError, ValueError) as e: print('SYNTAX', e)";
    for (const cmd of pythonCmd === undefined ? ["python3", "python", "py"] : [pythonCmd].filter(Boolean)) {
      const r = spawnSync(cmd, ["-I", "-c", code], { input: text, encoding: "utf-8", timeout: 20_000, windowsHide: true });
      const verdict = /^(PARSED|SYNTAX)(.*)/.exec(r.stdout ?? "");
      if (!verdict) continue; // not installed, or the Windows store stub
      pythonCmd = cmd;
      return verdict[1] === "SYNTAX" ? firstLine(verdict[2]) : null;
    }
    pythonCmd = pythonCmd ?? null;
    return null;
  }
  const js = /\.([cm]?)js$/i.exec(rel);
  if (js) {
    // .js may be either module system, so only text that parses as neither is an error.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "critic-js-"));
    try {
      let last = null;
      for (const ext of js[1] ? [`${js[1].toLowerCase()}js`] : ["cjs", "mjs"]) {
        const f = path.join(dir, `check.${ext}`);
        fs.writeFileSync(f, text);
        const r = spawnSync(process.execPath, ["--check", f], { encoding: "utf-8", timeout: 20_000, windowsHide: true });
        if (r.error || r.status === 0) return null;
        last = /^\w*Error: .*/m.exec(r.stderr ?? "")?.[0] ?? null;
      }
      return last && firstLine(last);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  return null;
}

// Pass 4. `files` is what would be committed.
function contentProblems(genomeDir, files) {
  const out = [];
  let total = 0;
  for (const rel of files) {
    const full = path.join(genomeDir, rel);
    const size = fs.statSync(full).size;
    total += size;
    if (size > MAX_FILE_BYTES) { out.push({ file: rel, ref: `${Math.round(size / 1024)} KB`, kind: "too-large" }); continue; }
    const text = readText(full);
    if (text == null) {
      if (/\.md$/i.test(rel)) out.push({ file: rel, ref: rel, kind: "binary" });
      continue;
    }
    // The skill may have a directory of the same name; a pointer that lands in it is the skill's own.
    const own = (ref) => { const p = insideGenome(genomeDir, path.join(path.dirname(rel), ref)); return !!p && fs.existsSync(p); };
    const staging = [...text.matchAll(/\.\.\/(?:evidence|history|tasks|guide|solve|refs)\/|mutator-work[\\/]round-/g)].find((m) => !own(m[0]));
    if (staging) out.push({ file: rel, ref: staging[0], kind: "container-path" });
    const bad = syntaxError(rel, text);
    if (bad) out.push({ file: rel, ref: bad, kind: "syntax" });
    if (rel.toLowerCase() !== "skill.md") continue;
    const { fm, body } = splitFrontmatter(text);
    const description = frontmatterDescription(fm);
    // No frontmatter at all is harmless (the body is what is delivered). An unclosed block is not: it ends
    // up in the prompt as text.
    if (!fm) { if (/^---\r?\n/.test(text)) out.push({ file: rel, ref: "the `---` block at the top never closes", kind: "frontmatter" }); }
    else if (!description) out.push({ file: rel, ref: "no `description:`", kind: "frontmatter" });
    else if (description.length > MAX_DESCRIPTION_CHARS) out.push({ file: rel, ref: `description is ${description.length} characters (limit ${MAX_DESCRIPTION_CHARS})`, kind: "frontmatter" });
    if (!body.trim()) out.push({ file: rel, ref: "empty body", kind: "empty-body" });
    else if (body.length > MAX_BODY_CHARS) out.push({ file: rel, ref: `${body.length} characters of body (limit ${MAX_BODY_CHARS})`, kind: "too-large" });
  }
  if (total > MAX_TREE_BYTES && !out.some((b) => b.kind === "too-large")) out.push({ file: "(the whole skill)", ref: `${Math.round(total / 1024)} KB`, kind: "too-large" });
  return out;
}

// What the mutator is told to do about one problem on a fix-retry.
export function describeProblem(b) {
  switch (b.kind) {
    case "orphan": return `orphan → "${b.file}" is not reachable from SKILL.md by any chain of references — add a \`./skill/${b.file}\` mention or a markdown link from SKILL.md (or another reachable file), or delete the file`;
    case "reserved-name": return `reserved-name → "${b.ref}" is a RESERVED name that is silently stripped from the committed skill — rename it (e.g. references/, guides/) and update every pointer`;
    case "missing-skill-file": return `missing-skill-file → ${b.file} points at \`${b.ref}\`, which does not exist — create it or correct the pointer`;
    case "missing-doc": return `missing-doc → ${b.file} links to ${b.ref}, which does not exist — create it or correct the link`;
    case "missing-anchor": return `missing-anchor → ${b.file} links to ${b.ref}, but that file has no such heading`;
    case "escape": return `escape → ${b.file} uses the path ${b.ref}; write paths as \`./skill/<path>\`, never absolute or with \`..\``;
    case "frontmatter": return `frontmatter → SKILL.md: ${b.ref}; it must open with a \`---\` block holding \`name:\` and \`description:\``;
    case "empty-body": return "empty-body → SKILL.md has no instructions below the frontmatter, and that text is all the solver is guaranteed to see";
    case "too-large": return `too-large → ${b.file}: ${b.ref}. Keep only what the solver needs`;
    case "binary": return `binary → ${b.file} is not a text file`;
    case "container-path": return `container-path → ${b.file} mentions \`${b.ref}\`, a directory only you can see; the solver has nothing but \`./skill/\`. Copy in what it needs, or drop the mention`;
    case "syntax": return `syntax → ${b.file} does not parse: ${b.ref}`;
    default: return `${b.kind} → ${b.ref} (in ${b.file})`;
  }
}

// Returns { ok, broken: [{file, ref, kind}] }. `parentDir` is the genome this candidate was mutated from.
export function checkReferences(genomeDir, { parentDir = null } = {}) {
  let broken = findProblems(genomeDir);
  if (parentDir && fs.existsSync(parentDir)) {
    // Numbers in a content finding (sizes) may move without it being a new problem. An empty body is always
    // one: the only parent that has it is the --scratch stub, and authoring it is the round's whole job.
    const key = (b) => JSON.stringify([b.kind, b.file, CONTENT_KINDS.has(b.kind) ? null : b.ref]);
    const inherited = new Set(findProblems(parentDir).filter((b) => b.kind !== "empty-body").map(key));
    broken = broken.filter((b) => !inherited.has(key(b)));
  }
  return { ok: broken.length === 0, broken };
}

const CONTENT_KINDS = new Set(["frontmatter", "empty-body", "too-large", "binary", "container-path", "syntax"]);

function findProblems(genomeDir) {
  const broken = [];
  const allFiles = walkAll(genomeDir);

  // Pass 1 — reference integrity, collecting the reachability edges as a byproduct.
  const targetsByMd = new Map(); // lowercased fwd-slash rel -> Set<abs target>
  for (const rel of walkMd(genomeDir)) {
    targetsByMd.set(rel.toLowerCase(), collectRefs(genomeDir, rel, allFiles, broken));
  }

  // Pass 2 — reserved names: anything skillExclude would silently drop from the committed snapshot.
  // Flag the offending ROOT (eval/, skill-building/, or the .git/node_modules segment) once, not
  // every file under it.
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
    const reach = (low) => { if (byLower.has(low) && !reachable.has(low)) { reachable.add(low); queue.push(low); } };
    while (queue.length) {
      const cur = queue.shift();
      if (!targetsByMd.has(cur)) {
        const text = readText(path.join(genomeDir, byLower.get(cur)));
        if (text) for (const rel of kept) if (!reachable.has(rel.toLowerCase()) && mentions(text, rel)) reach(rel.toLowerCase());
      }
      // A Python package's __init__.py is loaded with its modules and named by no one.
      reach(path.posix.join(path.posix.dirname(cur), "__init__.py"));
      for (const abs of targetsByMd.get(cur) ?? []) {
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        const relT = path.relative(genomeDir, abs).split(path.sep).join("/").toLowerCase();
        const rels = stat.isDirectory()
          ? kept.map((k) => k.toLowerCase()).filter((k) => k.startsWith(relT.replace(/\/+$/, "") + "/"))
          : [relT];
        rels.forEach(reach);
      }
    }
    for (const rel of kept) {
      if (!reachable.has(rel.toLowerCase())) broken.push({ file: rel, ref: rel, kind: "orphan" });
    }
  }

  return broken.concat(contentProblems(genomeDir, kept));
}
