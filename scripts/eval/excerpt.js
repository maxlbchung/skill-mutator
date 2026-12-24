// Skill-cell evidence (pipeline §1: full-trajectory evidence, not score aggregates). A cell's
// artifacts hold everything about how a rollout went — the task it was given, the deliverable it
// wrote, the grader's verdict, and the transcript — but they are PRUNED once the evaluation
// settles. So at eval-end we assemble a compact evidence blob for EVERY skill cell (all tasks, all
// replicates, any status) and persist it (db.saveExcerpt) before the prune; a mutator reads them on
// demand:
//
//   excerptStream(file)          — reduce one stream.jsonl to a compact "[assistant]/[tool]/…" trajectory
//   buildEvidence({cellDir,…})   — task + deliverable + grader verdict + full trajectory, one blob
//   captureExcerpts(db, evalId…) — at eval-end, persist every skill cell's evidence blob — those
//                                  blobs are what survive pruning.

import fs from "node:fs";
import path from "node:path";
import { cellDirName, replicateWidth } from "./cells.js";

// Trajectory-tail budget within the evidence blob. The briefing shows at most a few blobs, so these
// caps bound both DB growth and briefing size. (2600 since the solve phase: the eval model's
// thinking is kept as contrast material against the mutator's own demonstrations.)
export const EXCERPT_MAX_CHARS = 2600;
// Guardrail on one assembled evidence blob (per-section caps keep normal blobs under this).
export const EVIDENCE_MAX_CHARS = 12000;
// Full-capture budgets (captureExcerpts): the pull-based mutator reads the COMPLETE compacted
// trajectory of every cell, so the trajectory section and whole blob get far larger windows than a
// tail excerpt — enough to hold a full rollout, still bounded against a runaway transcript.
export const FULL_EXCERPT_MAX_CHARS = 50_000;
export const FULL_EVIDENCE_MAX_CHARS = 60_000;
// Solve-phase demonstration budgets (buildSolveEvidence): the mutator model's OWN rollout is the
// distillation source, so its trajectory gets a much larger window than a failure excerpt.
export const SOLVE_EXCERPT_MAX_CHARS = 6000;
export const SOLVE_EVIDENCE_MAX_CHARS = 10000;

// Cell files that are harness plumbing, not evidence (the transcript is summarized separately).
const HARNESS_FILES = new Set(["stream.jsonl", "supervisor.log", "stderr.log", "eval.log", "result.json", ".done", ".failed", ".workspace"]);

const clip = (s, n) => {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

// Per-item budgets of a trajectory line. `brief` is one flattened line each, for tail excerpts. `full` is
// what the staged evidence uses: the 50k section budget was never the limit there, these were — the agent
// wrote a program or ran a command and the mutator saw its first 200 characters on one line.
const DETAIL = {
  brief: { text: 400, input: 200, error: 300, output: 0, result: 400, lines: false },
  full: { text: 1500, input: 1500, error: 800, output: 400, result: 1500, lines: true },
};

// Cut to n characters, saying how much is gone.
const cut = (s, n) => { const t = String(s).trim(); return t.length > n ? `${t.slice(0, n)}… [+${t.length - n} chars]` : t; };

// A tool call's input as the agent wrote it: `key: value` lines with real newlines, not escaped JSON. The
// long values (file bodies, commands) come last and share what the short ones leave.
function toolInput(input, n) {
  const pairs = Object.entries(input ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]).sort((a, b) => a[1].length - b[1].length);
  let left = n;
  return pairs.map(([k, v]) => { const t = cut(v, Math.max(80, left)); left -= t.length; return t.includes("\n") ? `${k}:\n${t}` : `${k}: ${t}`; }).join("\n");
}

const toolResultText = (b) => typeof b.content === "string"
  ? b.content
  : Array.isArray(b.content) ? b.content.filter((x) => x?.type === "text").map((x) => x.text).join(" ") : "";

// One stream.jsonl → a compact trajectory: assistant text, tool calls (name + clipped input), tool
// errors, and the final result. `detail: "full"` (DETAIL) keeps newlines, longer items, and the start of
// successful tool output — what the agent was looking at when it went wrong. `keepThinking`
// additionally keeps the model's thinking blocks (clipped per block) — the reasoning is the whole
// point of a solve-phase demonstration, and the contrast material in a failure excerpt. Overflow:
// keeps the TAIL by default (failures materialize at the end of a trajectory), or head+tail with
// elide: "middle" (a demonstration's approach sits at the START, its conclusion at the end).
export function excerptStream(streamFile, { maxChars = EXCERPT_MAX_CHARS, keepThinking = false, thinkingClip = 800, elide = "tail", detail = "brief" } = {}) {
  const d = DETAIL[detail];
  const show = (s, n) => (d.lines ? cut(s, n) : clip(s, n));
  let raw;
  try { raw = fs.readFileSync(streamFile, "utf-8"); } catch { return null; }
  const lines = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim().replace(/^﻿/, "");
    if (!text) continue;
    let obj;
    try { obj = JSON.parse(text); } catch { continue; }
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      for (const b of obj.message.content) {
        if (b.type === "text" && b.text?.trim()) lines.push(`[assistant] ${show(b.text, d.text)}`);
        else if (keepThinking && b.type === "thinking" && b.thinking?.trim()) lines.push(`[thinking] ${show(b.thinking, thinkingClip)}`);
        else if (b.type === "tool_use") lines.push(`[tool] ${b.name ?? "?"} ${d.lines ? toolInput(b.input, d.input) : clip(JSON.stringify(b.input ?? {}), d.input)}`);
      }
    } else if (obj.type === "user" && Array.isArray(obj.message?.content)) {
      for (const b of obj.message.content) {
        if (b.type !== "tool_result") continue;
        const t = toolResultText(b);
        if (!t.trim()) continue;
        if (b.is_error) lines.push(`[tool error] ${show(t, d.error)}`);
        else if (d.output) lines.push(`[tool output] ${show(t, d.output)}`);
      }
    } else if (obj.type === "result" && typeof obj.result === "string" && obj.result.trim()) {
      lines.push(`[result] ${show(obj.result, d.result)}`);
    }
  }
  if (!lines.length) return null;
  let out = lines.join("\n");
  if (out.length > maxChars) out = elide === "middle" ? clipMiddle(out, maxChars) : "…" + out.slice(-maxChars);
  return out;
}

// Read a file as text, or null if missing, oversized, or binary (NUL byte) — every evidence source
// is optional, so readers never throw.
function textOrNull(file, maxBytes = 256 * 1024) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > maxBytes) return null;
    const raw = fs.readFileSync(file);
    if (raw.includes(0)) return null;
    return raw.toString("utf-8");
  } catch { return null; }
}

// Middle-elide to n chars. Unlike the transcript (tail-biased), task statements and programs carry
// signal at BOTH ends — constraints sit at the bottom of a statement, main() at the bottom of a
// program — so keep head + tail.
function clipMiddle(text, n) {
  const t = String(text).replace(/\r\n?/g, "\n").trim();
  if (t.length <= n) return t;
  const head = Math.ceil(n * 0.6);
  return `${t.slice(0, head)}\n…[${t.length - n} chars elided]…\n${t.slice(t.length - (n - head))}`;
}

// The task block of a cell's prompt file. Prompts are `<skill body>…# Task\n\n<task block>`
// (prompts.js); the mutator already has the skill body, so evidence keeps only the task block.
function taskBlock(promptFile, cap) {
  const raw = textOrNull(promptFile);
  if (!raw) return null;
  const i = raw.lastIndexOf("\n# Task\n");
  return clipMiddle(i >= 0 ? raw.slice(i + 1) : raw, cap);
}

// Concatenate a directory's text files as "── <rel> ──" sections until the budget runs out.
// topLevelOnly skips subdirectories (the cell cwd contains output/ and skill/, shown elsewhere).
function filesSection(dir, { cap, perFile, topLevelOnly = false, skip = () => false } = {}) {
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const parts = [];
  let used = 0;
  const walk = (entries, rel) => {
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (used >= cap) return;
      const relName = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (topLevelOnly) continue;
        try { walk(fs.readdirSync(path.join(dir, relName), { withFileTypes: true }), relName); } catch {}
        continue;
      }
      if (skip(relName)) continue;
      const body = textOrNull(path.join(dir, relName));
      if (body == null || !body.trim()) continue;
      const clipped = clipMiddle(body, Math.min(perFile, cap - used));
      used += clipped.length;
      parts.push(`── ${relName} ──\n${clipped}`);
    }
  };
  walk(names, "");
  return parts.length ? parts.join("\n") : null;
}

// The grader's verdict lines from result.json: every test's score plus its detail string (the
// "first failure: test 2/2: timeout (12s)" that tells wrong-answer from too-slow). Deduped —
// graders often repeat one summary across tests.
function graderVerdict(cellDir) {
  const raw = textOrNull(path.join(cellDir, "result.json"));
  if (!raw) return null;
  try {
    const tests = JSON.parse(raw)?.tests;
    if (!Array.isArray(tests) || !tests.length) return null;
    const seen = new Set();
    return tests.map((t) => {
      const d = typeof t.detail === "string" && t.detail.trim() && !seen.has(t.detail) ? (seen.add(t.detail), ` — ${clip(t.detail, 400)}`) : "";
      return `${t.name}: ${t.score}${d}`;
    }).join("\n");
  } catch { return null; }
}

// cells.outcome in the mutator's terms, or null for a cell that ended normally. First in the blob: a run
// that was cut off reads very differently from one that finished and was wrong.
const OUTCOMES = [
  [/^max-turns/, "The agent RAN OUT OF TURNS and was stopped mid-work. What it had written by then was graded as is."],
  [/^tool-hang: ?(.*)/, "The run was KILLED: its last tool call ($1) ran on with no output until the time limit. What was on disk by then was graded as is."],
  [/^context-overflow/, "The run was STOPPED: the conversation outgrew the model's context window. What was on disk by then was graded as is."],
  [/^grader-crash: ?(.*)/s, "The deliverable CRASHED THE GRADER, so it scored 0 ($1). It is malformed in some way the grader could not read."],
  [/^infra-/, "This run was lost to the environment, not to the skill, and has no score. Ignore it as evidence."],
];
function outcomeNote(outcome) {
  for (const [rx, note] of OUTCOMES) { const m = rx.exec(outcome ?? ""); if (m) return note.replace("$1", () => m[1] ?? ""); }
  return null;
}

// Assemble ONE cell's evidence blob: how it ended if not normally, what the agent was asked, the task files it saw, what it
// delivered, how the grader judged it, and how the rollout went. Every section is best-effort — a
// cell with only a transcript still yields trajectory-only evidence. trajectoryMaxChars/maxChars/
// elide/detail size the trajectory section and whole blob: tail-clipped at the defaults, full-capture
// (FULL_* + middle elide) for captureExcerpts.
export function buildEvidence({ cellDir, promptFile, keepThinking = false, trajectoryMaxChars = EXCERPT_MAX_CHARS, maxChars = EVIDENCE_MAX_CHARS, elide = "tail", detail = "brief", outcome = null }) {
  const S = [];
  const push = (title, body) => { if (body && String(body).trim()) S.push(`═══ ${title} ═══\n${String(body).trim()}`); };
  push("HOW THIS RUN ENDED", outcomeNote(outcome));
  push("task given to the agent", taskBlock(promptFile, 1200));
  push("task files in the cell workspace", filesSection(cellDir, {
    cap: 3600, perFile: 2000, topLevelOnly: true, skip: (n) => HARNESS_FILES.has(n),
  }));
  push("agent's deliverable (output/)", filesSection(path.join(cellDir, "output"), { cap: 3000, perFile: 2400 }));
  push("grader result", graderVerdict(cellDir));
  push("trajectory (how the rollout went)", excerptStream(path.join(cellDir, "stream.jsonl"), { keepThinking, maxChars: trajectoryMaxChars, elide, detail }));
  if (!S.length) return null;
  const out = S.join("\n\n");
  return out.length > maxChars ? out.slice(0, maxChars) + "…" : out;
}

// A solve-phase DEMONSTRATION blob (pipeline: the mutator model solved this task itself; the
// briefing shows HOW so the mutator can distill the method into the skill). Leaner sections than
// buildEvidence — no workspace-files dump (the paired failure evidence already shows the task
// files) — but a much larger, thinking-preserving trajectory window, middle-elided so both the
// approach (head) and the conclusion (tail) survive an overflow.
export function buildSolveEvidence({ cellDir, promptFile }) {
  const S = [];
  const push = (title, body) => { if (body && String(body).trim()) S.push(`═══ ${title} ═══\n${String(body).trim()}`); };
  push("task", taskBlock(promptFile, 1200));
  push("deliverable (output/)", filesSection(path.join(cellDir, "output"), { cap: 3000, perFile: 2400 }));
  push("grader result", graderVerdict(cellDir));
  push("how it was solved (the demonstration — thinking included)", excerptStream(path.join(cellDir, "stream.jsonl"), {
    maxChars: SOLVE_EXCERPT_MAX_CHARS, keepThinking: true, elide: "middle",
  }));
  if (!S.length) return null;
  const out = S.join("\n\n");
  return out.length > SOLVE_EVIDENCE_MAX_CHARS ? out.slice(0, SOLVE_EVIDENCE_MAX_CHARS) + "…" : out;
}

// At eval-end (cells settled, artifacts not yet pruned): persist an evidence blob for EVERY skill
// cell — all tasks, all replicates, any status (a failed/crashed cell's partial artifacts are
// evidence too, especially for cost blowups). Each blob carries the complete compacted trajectory,
// FULL_*-budgeted and middle-elided. Capture must never fail the round, so each cell is best-effort. A
// cell with no transcript on disk is skipped: when a partial evaluation is resumed, its earlier cells were
// already captured and pruned, and capturing the empty dir again replaced their evidence with a stub.
export function captureExcerpts(db, evalId, { workDir, model, replicates }) {
  const width = replicateWidth(replicates);
  for (const c of db.cellsFor(evalId)) {
    if (c.condition !== "skill") continue;
    const dir = path.join(workDir, "cells", cellDirName({ model, condition: "skill", task: c.task, replicate: c.replicate }, width));
    if (!fs.existsSync(path.join(dir, "stream.jsonl"))) continue;
    try {
      const ex = buildEvidence({
        outcome: c.outcome,
        detail: "full",
        cellDir: dir,
        promptFile: path.join(workDir, "prompts", c.task, "skill.md"),
        keepThinking: true,
        trajectoryMaxChars: FULL_EXCERPT_MAX_CHARS,
        maxChars: FULL_EVIDENCE_MAX_CHARS,
        elide: "middle",
      });
      if (ex) db.saveExcerpt(evalId, { condition: "skill", task: c.task, replicate: c.replicate }, ex);
    } catch { /* best-effort — missing/corrupt artifacts just mean thinner evidence */ }
  }
}
