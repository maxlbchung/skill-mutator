# `scripts/eval/` — re-sync note (design v2 §4, §10 step 9)

This directory is a **lean, stateless fork of skill-eval's evaluation core**. skill-eval is no longer a
runtime dependency (design v2): we copied the cell-running mechanics here and own them. The canonical
skill-eval stays pristine — we copy mechanics, we never edit upstream. When skill-eval ships a fix to
one of these mechanics, re-sync by hand using the table below.

**Upstream checkout:** `../../Skills/skill-eval` (sibling). **Synced from commit:** `f5fa677` (2026-06-15).

## Provenance of each file

| File | Provenance | Upstream | Re-sync method |
|---|---|---|---|
| `stream-metrics.js` | **adapted** | `scripts/stream-metrics.js` | By hand. Token/step counting is upstream's; local: `stop`, `agentVersion`, `backgroundTasks`, `pendingTool`, and `failed` also covers `error_*` subtypes. |
| `supervisor.js` | **adapted** | `scripts/supervisor.js` | By hand. The `MAX_PATH`/spawn + tree-kill logic is upstream's; local: `--cwd`, prompt on stdin (not argv), isolation via `../agent-env.js`, a result grace that waits for background tasks, POSIX process-group kill. |
| `prompts.js` | **adapted** | `scripts/prompts.js` | By hand. Local: the skill prompt opens with a `Base directory for this skill:` line, so a body starting with `/` or `-` is not read as a command or flag. |
| `suite.js` | **verbatim** | `scripts/suite.js` | Replace wholesale (imports only `./prompts.js`). |
| `cells.js` | **clean extract** | `scripts/config.js` | `cells` / `cellDirName` / `replicateWidth` / `isEvalExcluded` / `EVAL_EXCLUDE`. Diff these functions vs config.js by hand; the config-loading / matrix-override / suites-validation surface is NOT taken. |
| `cost.js` | **clean extract** | `scripts/metrics.js` | `cellCost` / `cellMeanScore` / `cellEffort` only. The baseline/control roll-ups in metrics.js (`sessionRollup`, `overTime`) are NOT taken. `pricing` comes from the mutator config, not skill-eval's. |
| `snapshot.js` | **surgical extract — PARITY LINCHPIN** | `scripts/session.js` | `hashTree` / `walkFiles` / `copyTree` / `skillExclude` / `SNAPSHOT_EXCLUDE` are byte-for-byte upstream. Genome-hash parity rides on this — diff vs session.js by hand and re-run the parity gate (below) on every re-sync. |
| `scheduler.js` | **surgical extract** | `scripts/builds.js` | The build mechanics + concurrency pump. The DB write (`db.writeBuildMetrics`) is DROPPED (the orchestrator's `onCell` settles cells). Spawn routed through the launcher. Diverges by construction. |
| `runner.js` | **surgical extract** | `scripts/eval-runner.js` | `validateResultJson` is verbatim; the grader spawn drops `db.ingestTests`/`db.setCellStatus` → RETURNS `{scoreSum,total,tests}`. Spawn routed through the launcher. Diff `validateResultJson` vs upstream on re-sync. |
| `workspace.js`, `excerpt.js` | **local** | — | No upstream counterpart. |
| `evaluate.js` | **rewritten** | replaces `session.js` `prepareSession` + `builds.js` `runBuilds` + `eval-runner.js` `runTests`, minus all DB writes | Not a copy. Re-derive only if the upstream cell-layout / build-grade contract changes. |

Only `suite.js` is still a verbatim copy (re-sync wholesale). The **adapted** files and the **extracts**
diverge from upstream (listed changes; DB writes stripped; spawns routed through the launcher) and **must be
diffed by hand** — replacing one wholesale silently brings back the scoring bugs those changes fixed.
`test/eval-soundness.test.mjs` pins the behaviour.

## The parity gate (run on every re-sync — design §10 step 1, §11)

`snapshot.js`'s `hashTree` must produce byte-identical hashes to skill-eval's, or genome dedup/resume
breaks. Assert it against the existing content-addressed genomes:

```bash
node -e "import('./scripts/eval/snapshot.js').then(({hashTree})=>{const fs=require('fs'),p=require('path');\
const d='data/genomes';let bad=0;for(const h of fs.readdirSync(d).filter(x=>!x.startsWith('.')))\
if(hashTree(p.join(d,h))!==h){bad++;console.log('MISMATCH',h)}\
console.log(bad?('PARITY FAILED: '+bad):'PARITY OK');process.exit(bad?1:0)})"
```

A green run means a genome hashed by the fork equals the `skill_hash` skill-eval would record for it.
