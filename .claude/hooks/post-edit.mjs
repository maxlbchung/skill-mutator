// PostToolUse (Edit/Write) reminder for the #1 trap in this repo: scripts/*.js is loaded ONCE at
// process startup, and `node run.mjs --serve` REUSES an already-running dashboard — so after a
// server-side edit you silently keep exercising stale code unless you restart the right process.
// Emits additionalContext only when it actually applies (dashboard up, or a run marked running);
// silent otherwise. Also flags seed-skill edits (they change the seed hash => run identity).

import path from "node:path";
import { readStdin, apiGet, loadPort, discoverStores, runningRuns, ROOT } from "./lib.mjs";

const emit = (msg) => {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: msg } }));
  process.exit(0);
};

try {
  const input = JSON.parse((await readStdin()) || "{}");
  const fp = input?.tool_input?.file_path;
  if (!fp) process.exit(0);
  const rel = path.relative(ROOT, path.resolve(fp)).split(path.sep).join("/");
  if (rel.startsWith("..")) process.exit(0);

  const isServerCode = /^(scripts\/(?!webpages\/).*\.(c|m)?js|run\.mjs|config\.json|agents\/.*\.mjs|fakes\/.*\.mjs)$/.test(rel);
  const isWebpage = /^scripts\/webpages\//.test(rel);
  const isSeedSkill = /^(skills|demo)\/[^/]+\//.test(rel) && !/\/eval\//.test(rel) && !/skill-building\//.test(rel);

  if (!isServerCode && !isWebpage && !isSeedSkill) process.exit(0);

  const notes = [];
  const port = loadPort();

  if (isWebpage) {
    const health = await apiGet(port, "/api/health", 600);
    if (health?.service === "skill-mutator") {
      notes.push(`Edited ${rel}: scripts/webpages/ is served fresh from disk — NO server restart needed, just reload the browser at http://localhost:${port}.`);
    }
  }

  if (isServerCode) {
    const health = await apiGet(port, "/api/health", 600);
    if (health?.service === "skill-mutator") {
      notes.push(
        `Edited ${rel}: the dashboard on port ${port} loaded scripts/*.js at startup and is NOW STALE. ` +
        "Re-running `node run.mjs --serve` will NOT pick it up (it reuses the live server). Restart it: " +
        "POST http://localhost:" + port + "/api/restart (refused while a run is live), or kill the PID " +
        "(`netstat -ano | findstr :" + port + "`) and start it again. Never `taskkill /IM node.exe`."
      );
    }
    const rows = discoverStores().flatMap((s) => runningRuns(s));
    if (rows.length) {
      notes.push(
        `Runs marked 'running' exist (e.g. ${rows[0].id}). If a loop is actually alive it holds the OLD ` +
        "code in memory — this edit only takes effect on the next loop process (resume or new run). " +
        "Check with `node .claude/hooks/run-status.mjs`."
      );
    }
  }

  if (isSeedSkill) {
    notes.push(
      `Edited ${rel}: this is a SEED skill. The seed's content hash is part of the run identity — ` +
      "re-launching the same experiment after this edit derives a NEW run id (fresh run, no resume). " +
      "A currently-running loop is unaffected (it works from the immutable genome store, not this dir)."
    );
  }

  if (notes.length) emit(notes.join("\n"));
  process.exit(0);
} catch {
  process.exit(0);
}
