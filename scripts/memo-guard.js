// Advisory: did an edit copy text out of ONE training task (an input row, a question, a worked answer)?
// Such a rule can win on train, buys nothing on validation, and costs tokens on every task. The result is
// only ever a note on the attempt, for later rounds and for the dashboard: it is a heuristic, so it must
// not reject or re-run anything. Measured on the 12 benchmark suites: seed skills and method prose do not
// fire, but standard schema or API wording ("foreign key … references …") occasionally does.
//
// TRAIN ONLY. Callers pass the training suite; nothing here may ever be pointed at validation or test, and
// only a task's prompt and declared inputs are read, never the grader's files beside them.
//
// The unit is a run of 8 words and at least 40 characters found in one task only, where every 3 words of it
// are also unique to that task. The second half is what drops boilerplate: "takes a list of integers and
// returns the" may occur in one task, but its parts occur in many.

import fs from "node:fs";
import path from "node:path";
import { treeTexts } from "./diff.js";

const WORDS = 8;
const PART = 3;
const MIN_CHARS = 40;

// [{ id, text }] for a loaded suite: what the solver is given for each task.
export function taskTexts(suite, suiteDir) {
  return (suite.tasks ?? []).map((t) => {
    const inputs = [t.inputs ?? []].flat().map((rel) => {
      const dir = path.join(suiteDir, "fixtures", String(t.id));
      const file = path.resolve(dir, String(rel));
      try { return file.startsWith(path.resolve(dir) + path.sep) && fs.statSync(file).size <= 256 * 1024 ? fs.readFileSync(file, "utf-8") : ""; } catch { return ""; }
    });
    return { id: String(t.id), text: [t.prompt ?? "", ...inputs].join("\n") };
  });
}

// Words without punctuation or table rules; a task's own id is dropped, or it would make shared
// instructions look unique ("Task t4: read the …").
const wordsOf = (text, id = null) =>
  text.toLowerCase().split(/[^\p{L}\p{N}_.\-/]+/u).filter((w) => /[\p{L}\p{N}]/u.test(w) && w !== id);
const grams = (words, n) => words.slice(0, Math.max(0, words.length - n + 1)).map((_, i) => words.slice(i, i + n).join(" "));

// An id worth searching for on its own ("wtq-1042"); a short one ("t4") only counts as "task t4".
const idPattern = (id) => new RegExp(`${id.length >= 5 && /\d/.test(id) ? "" : "\\btask[\\s_#-]*"}(?<![\\w-])${id.replace(/[^\w]/g, "\\$&")}(?![\\w-])`, "i");

// [{ task, file, text }], at most one per task and file: what the edit from parentDir to candidateDir took
// from a single training task.
export function memorisedText({ parentDir, candidateDir, tasks }) {
  const parent = [...treeTexts(parentDir).values()].join("\n");
  const old = new Set(grams(wordsOf(parent), WORDS));
  const files = treeTexts(candidateDir);
  const added = new Map(); // run -> file it was added in
  for (const [file, text] of files) for (const run of grams(wordsOf(text), WORDS)) if (run.length >= MIN_CHARS && !old.has(run) && !added.has(run)) added.set(run, file);

  const seen = new Map(); // added run, or a part of one -> the ids of the tasks that contain it
  for (const run of added.keys()) for (const g of [run, ...grams(run.split(" "), PART)]) seen.set(g, new Set());
  if (added.size) for (const t of tasks) {
    const words = wordsOf(t.text, t.id.toLowerCase());
    for (const n of [WORDS, PART]) for (const g of grams(words, n)) seen.get(g)?.add(t.id);
  }
  const hits = new Map();
  for (const [text, file] of added) {
    if (seen.get(text).size !== 1 || grams(text.split(" "), PART).some((g) => seen.get(g).size !== 1)) continue;
    const [task] = seen.get(text);
    if (!hits.has(`${task}|${file}`)) hits.set(`${task}|${file}`, { task, file, text });
  }
  for (const t of tasks) {
    const re = idPattern(t.id);
    if (re.test(parent)) continue;
    for (const [file, text] of files) {
      const m = re.exec(text);
      if (m && !hits.has(`${t.id}|${file}`)) hits.set(`${t.id}|${file}`, { task: t.id, file, text: m[0].trim() });
    }
  }
  return [...hits.values()];
}

// One line for the attempt's note, or null.
export function memoNote(hits) {
  if (!hits.length) return null;
  const { task, file, text } = hits[0];
  return `possible copied training text (may not transfer): ${file} contains "${text}", found only in training task ${task}${hits.length > 1 ? ` (+${hits.length - 1} more)` : ""}`;
}
