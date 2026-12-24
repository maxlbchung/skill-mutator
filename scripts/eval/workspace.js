// The build agent's working directory. It lives in the OS temp dir under a random name, NOT in the cell's
// artifact dir: the agent sees its cwd in its own system prompt, and the artifact path names the suite,
// split, model, condition, task and replicate, sits inside this git repo, and has every other cell of the
// evaluation next door. The harness's own files (stream.jsonl, logs, markers, result.json) never enter it.
//
//   openWorkspace(cellDir)          → { root, dir }   dir is the empty cwd; root holds nothing else
//   collectWorkspace(ws, cellDir)   move what the agent left into the artifact dir, after grading
//   dropStaleWorkspace(cellDir)     remove the workspace a crashed run left behind for this cell

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POINTER = ".workspace"; // in the artifact dir: where this cell's workspace is while it runs
const PREFIX = "work-";
// A command line that names a workspace. The reaper's (reap.js) only way to tell a leaked process is ours.
export const WORKSPACE_RX = /[\\/]work-\w{6}[\\/]project(?![\w-])/i;

// Expanded (no 8.3 short names or symlinks), so the path the agent is told matches the one tools report.
const tempRoot = () => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } };

export function openWorkspace(cellDir) {
  const root = fs.mkdtempSync(path.join(tempRoot(), PREFIX));
  const dir = path.join(root, "project"); // nested, so `ls ..` shows only itself
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(cellDir, POINTER), root);
  return { root, dir };
}

// Never throws: the cell is already graded, and a file some leaked process still holds open must not
// cost it its score. Returns the entries that could not be kept.
export function collectWorkspace({ root, dir }, cellDir) {
  const lost = [];
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch {}
  for (const name of entries) {
    const from = path.join(dir, name);
    // An agent file that shares a harness file's name keeps its content but not the name.
    const to = path.join(cellDir, fs.existsSync(path.join(cellDir, name)) ? `agent.${name}` : name);
    try { fs.renameSync(from, to); continue; } catch {} // EXDEV (temp on another volume), EPERM/EBUSY (locked)
    try { fs.cpSync(from, to, { recursive: true, force: true }); } catch (e) { lost.push(`${name}: ${e.message}`); }
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  if (!fs.existsSync(root)) try { fs.rmSync(path.join(cellDir, POINTER), { force: true }); } catch {}
  return lost;
}

export function dropStaleWorkspace(cellDir) {
  let root;
  try { root = fs.readFileSync(path.join(cellDir, POINTER), "utf-8").trim(); } catch { return; }
  if (!path.basename(root).startsWith(PREFIX) || path.dirname(root) !== tempRoot()) return;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
