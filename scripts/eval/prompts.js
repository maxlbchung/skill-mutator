// ─── ADAPTED from skill-eval ────────────────────────────────────────────────────────────────────
// upstream: skill-eval/scripts/prompts.js @ f5fa677 (2026-06-15). LOCAL DIVERGENCE: the skill prompt opens
// with the "Base directory" line (assemblePrompts). Otherwise upstream — merge by hand on re-sync.
// ────────────────────────────────────────────────────────────────────────────────────────────────
//
// Assembles the two build prompts (design §2, §8). The model is a CLI flag, not part of the prompt, so
// there are only ever TWO texts per task:
//   skill.md   — embeds the SKILL.md body verbatim (what the harness injects in production) + points
//                at ./skill/ for supporting files + the task.
//   control.md — the task only (required output names / element IDs); no skill.
// The build task, input fixtures, required outputs, and the runner command come from the suite/eval doc.

import fs from "node:fs";
import path from "node:path";

// Split a leading `--- ... ---` frontmatter block from the body. Tolerates BOM/CRLF.
export function splitFrontmatter(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: "", body: text };
  return { fm: m[1], body: m[2] };
}

export function frontmatterName(fm, fallback) {
  const m = /^name:\s*(.+?)\s*$/m.exec(fm);
  return m ? m[1].trim() : fallback;
}

export function skillName(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf-8");
  return frontmatterName(splitFrontmatter(text).fm, path.basename(skillDir));
}

export function skillBody(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf-8");
  return splitFrontmatter(text).body.trim();
}

// The frontmatter `description:` value — single-line, or a YAML folded/literal block
// (`description: >` / `|` followed by indented lines, joined with spaces). null when absent.
export function frontmatterDescription(fm) {
  const lines = fm.split(/\r?\n/);
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i === -1) return null;
  const head = lines[i].replace(/^description:\s*/, "").trim();
  if (head && !/^[>|][+-]?$/.test(head)) return head;
  const out = [];
  for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) out.push(lines[j].trim());
  return out.join(" ").trim() || null;
}

export function skillDescription(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf-8");
  return frontmatterDescription(splitFrontmatter(text).fm);
}

// Locate the eval contract doc case-insensitively (eval.md / EVAL.md) so it resolves
// on both case-sensitive and case-insensitive filesystems.
export function findEvalDoc(evalDir) {
  if (!fs.existsSync(evalDir)) return null;
  const match = fs.readdirSync(evalDir).find((f) => /^eval\.md$/i.test(f));
  return match ? path.join(evalDir, match) : null;
}

// The build prompt is the section under a "## Prompt" (or "# Prompt" / "Build Prompt")
// heading, bounded by the next heading at the same-or-higher level. Extracting only
// this section lets the contract doc ALSO carry human scoring prose without that prose
// leaking into the model's prompt. Returns null if there is no such section.
function extractPromptSection(body) {
  const lines = body.split(/\r?\n/);
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(?:build\s+)?prompt\s*$/i.exec(lines[i].trim());
    if (m) {
      start = i + 1;
      level = m[1].length;
      break;
    }
  }
  if (start === -1) return null;
  const out = [];
  for (let i = start; i < lines.length; i++) {
    const h = /^(#{1,6})\s+/.exec(lines[i]);
    if (h && h[1].length <= level) break;
    out.push(lines[i]);
  }
  return out.join("\n").trim() || null;
}

// Parse `key: <value>` frontmatter lines into an object. Values are JSON (zero-dep, unambiguous):
//   runner: ["python", "run-eval.py"]    →  ["python","run-eval.py"]
//   split: "train"                       →  "train"
// A value that isn't valid JSON is kept as its raw trimmed string. Shared by parseEvalMd (eval.md)
// and loadSuite (suite.md) so the two never disagree about how a frontmatter value is read.
export function parseFrontmatterFields(fm) {
  const out = {};
  for (const line of fm.split(/\r?\n/)) {
    const mm = /^([A-Za-z_]+):\s*(.*)$/.exec(line.trim());
    if (!mm) continue;
    let value = mm[2].trim();
    try {
      value = JSON.parse(value);
    } catch {
      /* keep raw string */
    }
    out[mm[1]] = value;
  }
  return out;
}

// eval.md frontmatter values are JSON (zero-dep, unambiguous), e.g.
//   runner: ["python", "run-eval.py"]
//   required: ["cleaned.csv"]
//   inputs: ["original.csv"]
// The build prompt is the "## Prompt" section of the body, falling back to the whole
// body for a greenfield doc whose body is nothing but the prompt.
export function parseEvalMd(evalMdPath) {
  const text = fs.readFileSync(evalMdPath, "utf-8");
  const { fm, body } = splitFrontmatter(text);
  const spec = { runner: null, required: [], inputs: [], elements: [], ...parseFrontmatterFields(fm) };
  if (!Array.isArray(spec.runner) || spec.runner.length === 0 || spec.runner.some((x) => typeof x !== "string")) {
    throw new Error(`eval.md frontmatter must set runner to a non-empty string array, e.g. runner: ["python","run-eval.py"]`);
  }
  for (const k of ["required", "inputs", "elements"]) {
    if (spec[k] == null) spec[k] = [];
    else if (!Array.isArray(spec[k])) spec[k] = [spec[k]];
  }
  const fmPrompt = typeof spec.prompt === "string" ? spec.prompt.trim() : "";
  spec.prompt = fmPrompt || extractPromptSection(body) || body.trim();
  if (!spec.prompt) throw new Error("eval.md must contain a build prompt (a '## Prompt' section, or a prompt body)");
  return spec;
}

function buildTaskBlock(spec) {
  const out = [`# Task\n\n${spec.prompt}\n`];

  if (spec.inputs.length) {
    // Inputs are delivered as real files in the cell's cwd (evaluate.js), not inlined — the author
    // decides what's a file (inputs) vs what's prose (the `## Prompt`). The prompt only names them,
    // so a large fixture doesn't bloat the prompt or get framed as pasted text.
    const list = spec.inputs.map((f) => "`" + f + "`").join(", ");
    const one = spec.inputs.length === 1;
    out.push(
      `\n## Input files\n\nThe input ${one ? "file is" : "files are"} in your current working ` +
        `directory — read ${one ? "it" : "them"} as needed: ${list}.\n`
    );
  }

  if (spec.required.length || spec.elements.length) {
    out.push(`\n## Required output\n`);
    if (spec.required.length === 1) {
      out.push(
        `\nWrite your result to \`output/${spec.required[0]}\` (relative to your current working directory). Create the \`output/\` directory if it does not exist.\n`
      );
    } else if (spec.required.length > 1) {
      const list = spec.required.map((f) => "`" + f + "`").join(", ");
      out.push(
        `\nWrite your deliverables into the \`output/\` directory (relative to your current working directory): ${list}. Create \`output/\` if it does not exist.\n`
      );
    }
    if (spec.elements.length) {
      const ids = spec.elements.map((e) => "`" + e + "`").join(", ");
      out.push(`\nThe output must include these element IDs: ${ids}.\n`);
    }
  }
  return out.join("");
}

// Returns { skill, control } prompt texts. `skillDir` is passed explicitly so the caller can point
// it at the immutable per-cell skill/ snapshot rather than the live source — guaranteeing the
// kept prompts can't drift from what actually graded. (Input files are delivered to each cell's
// cwd by evaluate.js; the prompt only names them, so it no longer reads the eval/ dir.)
export function assemblePrompts({ skillDir, evalSpec, promptOverride }) {
  const spec = promptOverride ? { ...evalSpec, prompt: promptOverride } : evalSpec;
  const task = buildTaskBlock(spec);

  const control = `${task}\n`;
  // The first line is how Claude Code itself introduces a loaded skill. It also keeps the skill's own first
  // characters off the front of the prompt, where a leading "/" is read as a slash command ("/clear …"
  // returned success without ever calling the model).
  const skill =
    `Base directory for this skill: ./skill\n\n` +
    `${skillBody(skillDir)}\n\n` +
    `---\n\n` +
    `The files bundled with this skill are available in \`./skill/\` — read them as needed.\n\n` +
    `${task}\n`;

  return { skill, control };
}
