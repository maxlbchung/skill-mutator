#!/usr/bin/env node
// Read-only SQL over a mutator.db — the safe way to inspect run state without fighting PowerShell
// quoting or risking a write while a loop (the single writer) is live.
//
//   node .claude/skills/db-and-artifacts/scripts/query.mjs "SELECT id,status FROM runs" [--db <path>]
//
// Default store: config.json "dataDir" (the active store) if set, else ./data/mutator.db, else the
// most recently modified mutator.db found under the project (root, data/*, runs/*, direct child
// dirs). Output: one JSON object per row.
// Only SELECT / WITH / PRAGMA / EXPLAIN are accepted — writes belong to the loop alone.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const argv = process.argv.slice(2);
const dbFlag = argv.indexOf("--db");
const dbArg = dbFlag !== -1 ? argv.splice(dbFlag, 2)[1] : null;
const sql = argv.join(" ").trim();

if (!sql) {
  console.error('usage: node query.mjs "SELECT ..." [--db <mutator.db>]');
  process.exit(1);
}
if (!/^\s*(select|with|pragma|explain)\b/i.test(sql)) {
  console.error("read-only: only SELECT / WITH / PRAGMA / EXPLAIN allowed (the loop is the single writer)");
  process.exit(1);
}

function discover() {
  // The configured active store wins outright — data/ is a container of stores.
  try {
    const dataDir = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf-8")).dataDir;
    if (dataDir) {
      const p = path.resolve(ROOT, dataDir, "mutator.db");
      if (fs.statSync(p).isFile()) return p;
    }
  } catch {}
  const found = [];
  const add = (p) => { try { if (fs.statSync(p).isFile()) found.push({ p, m: fs.statSync(p).mtimeMs }); } catch {} };
  add(path.join(ROOT, "data", "mutator.db"));
  add(path.join(ROOT, "mutator.db"));
  for (const parent of [ROOT, path.join(ROOT, "data"), path.join(ROOT, "runs")]) {
    let entries = [];
    try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch {}
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") add(path.join(parent, e.name, "mutator.db"));
    }
  }
  const preferred = found.find((f) => f.p === path.join(ROOT, "data", "mutator.db"));
  if (preferred) return preferred.p;
  found.sort((a, b) => b.m - a.m);
  return found[0]?.p ?? null;
}

const dbPath = dbArg ? path.resolve(dbArg) : discover();
if (!dbPath || !fs.existsSync(dbPath)) {
  console.error(`no mutator.db found${dbArg ? ` at ${dbArg}` : " (checked data/, root, runs/*, child dirs)"}`);
  process.exit(1);
}

let db;
try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
try {
  const rows = db.prepare(sql).all();
  console.error(`# ${dbPath} — ${rows.length} row(s)`);
  for (const r of rows) console.log(JSON.stringify(r));
} finally {
  db.close();
}
