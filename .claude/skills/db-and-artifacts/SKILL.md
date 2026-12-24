---
name: db-and-artifacts
description: Query mutator.db (runs, attempts, evaluations, cells, tests, genomes, excerpts) and navigate on-disk artifacts (genomes/, evals/, mutator-work/, .briefing.md). Use when inspecting run results, debugging rounds, tracing lineage, or answering "what happened in round N".
---

# mutator.db + on-disk artifacts

## Querying — always read-only

```sh
node .claude/skills/db-and-artifacts/scripts/query.mjs "SELECT id, status, suite FROM runs" [--db runs/exp1/mutator.db]
```

JSON per row; defaults to the active store named by config.json `dataDir` (data/ is a CONTAINER
of stores — `data/suites-v2/` active, `data/legacy/` the pre-2026-07-16 view-only archive), else
the newest `mutator.db` under the project.
It refuses non-SELECT statements on purpose: **the loop is the single writer**. Never write to the
DB from ad-hoc scripts — if state must change, it happens through the loop or the server's
`/api/control` (round caps).

## Mental model

The DB **indexes** the bytes; it doesn't contain them. Transcripts, prompts, result.json, and
file trees live on disk; rows resolve artifacts via `evaluations.artifacts_dir`. Evaluations are
**content-addressed by (genome_hash, suite, split, model, replicates)** and shared ACROSS runs —
that's the resume/dedup cache. `attempts` is per-run history; `genomes` is global lineage.

## Tables (what each row means)

| table | one row = | key semantics |
|---|---|---|
| `runs` | one mutation run | `status`: `'running'` is only settled to `'complete'` by a clean loop exit — a crashed loop leaves it `'running'` forever (cross-check with run-status). `launch_json` = exact replay spec; `rounds_target` = live round cap; `meta_md` = the meta skill (cross-round lessons, `metaSkillEvery`). |
| `attempts` | one candidate in one round (`sequence` > 0 = branching/population siblings) | `accepted` 1/0/NULL; `note` carries the reject reason (`mutate timed out`, critic text, `duplicate of round K` = never scored) or the gate's reading: `verdict WIN|TIE|LOSS` with Δ, SE and noise band (TIE is kept but proves nothing), or why a sibling / pool rival won; `composite`/`d_*` are TRAIN, `val_composite` is the VALIDATION composite the gate and champion rank on (NULL on runs older than the column); `d_*` compare with `parent_hash`; `ref_hashes` = extra merge parents (JSON array); round 0 = the seed. |
| `evaluations` | one (genome, suite, split, model, replicates) evaluation | `status='complete'` ⇒ reusable cache hit — earned ONLY with every cell complete (since 2026-07-08); `'partial'` ⇒ settled with failed cells (resumable like `'running'`: failed cells re-run on the next request; scores are survivor-means, excluded from aggregate charts, flagged ⚠ in the UI); `'running'` ⇒ in flight / crashed (resumable). Below `minEvalCompleteness` (config, 0.9) of its SKILL cells, or with any task left without a score, the evaluator refuses to score it (EvalIncompleteError) after one auto-retry + orphan sweep (`scripts/reap.js`). `eval_fingerprint = 'retired:…'` ⇒ its suite was edited mid-evaluation; never reused. |
| `cells` | one (condition, task, replicate) build | statuses: `pending → building → grading → complete` / `failed`; raw token counts + steps live here. `outcome` says how it ended (`eval/scheduler.js` `classifyBuild`): `ok`, `max-turns`, `tool-hang: <tool>`, `context-overflow`, `grader-crash: …` are all scored (`complete`); `infra-*` is why a cell is `failed` (NULL on cells older than the column). A settled eval can NOT hold `building` cells — finishEvaluation settles all non-terminal cells to `failed`, and openDb repairs legacy stuck rows on open. |
| `tests` | one grader test score within a cell | drill-down for "which test lost the points". |
| `genomes` | one immutable skill snapshot | `parent_hash` chain = lineage (`lineageOf` uses a recursive CTE). |
| `excerpts` | worst-rollout transcript tail per cell | the ONLY transcript piece surviving artifact pruning. |
| `test_runs` | one dashboard "run test" click | report-only; scores live in the evaluations it created. |
| `solutions` | one solve-phase attempt of one train task by the MUTATOR model | `best=1` = the attempt each briefing's demonstration comes from; `evidence` = condensed thinking-preserving blob; `transcript_path`/`cell_dir` point at RETAINED artifacts (never pruned); writes NO evaluations/cells rows on purpose. `runs.solve_status`: `'complete'` / `'aborted'` (mutator below `--solve-min-score` → the run was refused). |

## Canned queries

```sql
-- Recent runs and their state
SELECT id, suite, models, status, created_at, ended_at FROM runs ORDER BY created_at DESC LIMIT 10;

-- A run's story: every attempt, verdict, and why
SELECT round, sequence, accepted, note, d_composite, summary
  FROM attempts WHERE run_id = '<id>' ORDER BY round, sequence;

-- The champion of a greedy/branching run: the best KEPT skill on validation (scripts/champion.js).
-- Runs older than val_composite: ORDER BY round DESC (last kept). Population: the top entry of the
-- latest pool_snapshot. The skill the search continues from is the last kept one, not this.
SELECT round, candidate_hash, val_composite FROM attempts
  WHERE run_id = '<id>' AND accepted = 1 ORDER BY val_composite DESC, round LIMIT 1;

-- Why did round N fail? Cells first, then tests
SELECT c.status, c.task, c.replicate, c.output_tokens, c.steps
  FROM cells c JOIN evaluations e ON e.id = c.eval_id
 WHERE e.genome_hash = '<candidate_hash>' ORDER BY c.status;

SELECT task, name, AVG(score) mean FROM tests WHERE eval_id = '<eid>' AND condition='skill'
 GROUP BY task, name HAVING mean < 1 ORDER BY mean;

-- How a bad build actually went wrong (survives pruning)
SELECT task, replicate, excerpt FROM excerpts WHERE eval_id = '<eid>';

-- Rejected-round autopsy: mutate/critic failures have no scores
SELECT round, note FROM attempts WHERE run_id = '<id>' AND eval IS NULL AND round > 0;
```

## On-disk layout (per store; `data/` is a container — active store via config.json `dataDir`)

```
mutator.db                       the index (WAL — -wal/-shm siblings are normal, leave them)
                                 evaluations.artifacts_dir is STORE-RELATIVE since 2026-07-18:
                                 resolve via db.resolveArtifacts(), never join it to cwd
genomes/<64-hex-hash>/           immutable skill snapshots — NEVER edit (hashTree(dir)==hash;
                                 dedup/resume/diff/lineage all depend on it)
evals/<hash16>__<suite>[__model]/  per-evaluation cell artifacts:
    cells/<model>__<cond>__<task>__<rep>/  stream.jsonl, stderr.log, result.json, eval.log + the
                                 agent's workspace, moved here after grading. While a cell RUNS its
                                 workspace is <tmp>/work-XXXXXX/project (path in the cell's .workspace)
                                 completed cells are PRUNED unless the run used --keep;
                                 DB rows + excerpts survive
mutator-work/round-N/            one mutate CONTAINER — the agent's whole visible world:
    skill/                       the candidate being edited (committed to genomes/ on success)
                                 (round-N.cI = sibling I; .retry = second try after a duplicate;
                                 .fixK = repair after a critic complaint)
    refs/parent-N/, solve/, evidence/, history/, tasks/, guide/
                                 read-only staged copies; evidence/current/INDEX.md lists them
    briefing.md, feedback.md     the exact inputs this mutate got
    mutate.log                   the mutator's live transcript (survives timeouts — first stop
                                 when a round died; older stores: flat round-N.mutate.log)
solve/<runId>/attempt-<k>/       the solve phase's cells (mutator model solving train tasks bare):
    cells/<model>__control__<task>__00/stream.jsonl  full transcript incl. thinking — NEVER pruned
                                 (each mutate stages read-only copies into its container's solve/)
.briefing.md                     the exact briefing the mutator agent last received
```

## Gotchas

1. **Don't average `cells.score_sum` naively** — divide by `total` per cell; conditions other
   than `'skill'` (the opt-in `control` floor) must be filtered out of skill metrics.
2. **`evaluations` are shared across runs.** Deleting a run (`deleteRun`) intentionally keeps
   them; joining attempts→evaluations goes through `candidate_hash = genome_hash`, and the newest
   matching evaluation wins (there can be several).
3. **Cost is derived, not stored**: weighted tokens (`pricing.weights`) × the per-model rate,
   normalized to the seed. Use `scripts/eval/cost.js` / `scripts/score.js` rather than re-deriving.
4. **Artifacts you're reading may be pruned** — if `evals/.../rep0/` is missing for a complete
   cell, that's normal; check `excerpts` for the transcript tail instead.
5. **Opening the DB while a loop runs is safe** (WAL, read-only), but don't copy the bare .db file
   without its -wal or you snapshot torn state; stop the loop or use the query script live.
