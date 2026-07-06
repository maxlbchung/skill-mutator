---
name: dev-workflow
description: Editing, testing, and debugging the skill-mutator codebase - server restart rules, zero-spend verification with fakes, test conventions, env seams, design invariants, and how to diagnose a failed round. Use when changing anything under scripts/, run.mjs, agents/, or fakes/.
---

# Dev workflow — changing this codebase safely

## The edit → verify loop

1. **Edit.** Know which of the two reload worlds you're in:
   - `scripts/webpages/**` (the SPA): served **fresh from disk on every request**. No restart —
     reload the browser.
   - Everything else (`scripts/*.js`, `scripts/eval/`, `scripts/strategies/`, `server.js`,
     `run.mjs`): loaded **once at process startup**. A running dashboard/loop keeps the old code.
2. **Unit tests** (fast, pure, no DB/network/spend):
   ```sh
   npm test        # node --test test/*.test.mjs
   ```
3. **Zero-spend end-to-end** — the fakes exercise the REAL loop, DB, genome store, critic, gate,
   strategies, and dashboard with deterministic stand-ins (`fake-claude` scores from rules.json;
   `fake-mutator` makes scripted improving-then-regressing edits):
   ```sh
   node run.mjs --suite clean-train --holdout clean-test --rounds 6 --replicates 4
   ```
   Use a throwaway `--data-dir` (e.g. under the scratchpad) when you don't want to pollute `./data`.
4. **Real spend only when the user asks**, and only after 2–3 works dry.

## The stale-server trap (the #1 recurring mistake)

`node run.mjs --serve` **reuses** a dashboard already on the port — after editing server-side
code, re-running it silently reattaches you to the stale process. The dashboard shows a red
banner and `/api/health` reports `stale: true` when `scripts/*.js` is newer than the server
start. To actually restart:

- `POST http://localhost:5210/api/restart` — self-respawns (detached — Ctrl+C in the old
  terminal no longer owns it afterwards). **Refused while a run is live**; that refusal is
  protecting the run, not obstructing you.
- Or kill the specific PID: `netstat -ano | findstr :5210` → `taskkill /PID <pid> /F`. Never by
  image name (`node.exe` = Claude Code too).

Check `node .claude/hooks/run-status.mjs` before any restart.

## Invariants — things that look refactorable but are load-bearing

- **Env before import**: `scripts/config.js` reads `SKILL_EVAL_DATA_DIR` at module load and
  exports frozen absolute paths. Any script must set env *before* importing it (run.mjs does this
  with dynamic `import()` — copy that pattern in new entry points).
- **Single DB writer**: the serial loop is the only writer to `mutator.db` (plus the server's
  tiny `rounds_target` control writes). Never add a second writer path; readers are fine (WAL).
- **Genome store is immutable + content-addressed**: `hashTree(genomes/<hash>) === hash` and
  equals the evaluator's skillHash. Never hand-edit `data/genomes/**`; dedup, resume, diffs, and
  lineage all break silently. Change a skill by committing a NEW genome.
- **Zero dependencies, Windows-only, Node ≥ 22.5** (`node:sqlite`). Don't add npm packages or
  cross-OS shims; one documented environment is a design decision.
- **Fake-bin inheritance guard** (`run.mjs`): the dashboard is often a dry process, so its env
  carries fake bins; `--real` treats an inherited fakes/ path as unset. If you touch env plumbing,
  keep this — the failure it prevents is "real builds, fake edits" (silently meaningless runs).
- **The briefing is a one-way projection**: the mutator agent gets a rendered markdown file
  (scoped to its run), never DB access. Contamination boundary — keep it.
- **Prefer existing seams** over new fields/flags: e.g. multi-parent merge is repeated `--ref`
  dirs + `attempts.ref_hashes`, not a new schema concept; distillation reuses the mutator-model
  config. Before adding a knob, check whether an existing one already expresses the idea.

## Where to plug in

- **New strategy**: `scripts/strategies/<id>.js`, register in `strategies/index.js`. Strategies
  only decide *what to mutate and what to keep*; round mechanics (mutate → critic → evaluate →
  score) stay in the loop. Extra merge parents go through the `refs` array seam of `mutate()`.
- **New model**: add its rate to `config.json` `pricing.inputPerMTok` — the loop refuses to start
  without it.
- **New suite/benchmark**: use the `benchmark-to-suite` skill.
- **Score/formula changes**: `scripts/formulas.js` (the linear-term tree) + `score.js`; the
  legacy `score.wCost/wSteps` path must keep reproducing byte-identical composites for untouched
  configs (run ids depend on weights).
- **DB schema**: migrations are inline in `openDb()` as idempotent try/catch `ALTER TABLE`s. Old
  DBs must keep opening; the pre-v4 attempts-PK rebuild shows the pattern for anything bigger.

## Debugging a bad round — where the evidence lives

Work the chain in this order (each step is cheaper than re-running):

1. **The attempt row**: `attempts.note` says why it was rejected — `mutate timed out`, `mutate
   exited N`, critic complaints, `within noise (n tasks)` from the gate, or a plain negative delta.
2. **Mutator transcript**: `<data-dir>/mutator-work/round-N.mutate.log` — live-streamed, so it
   survives timeouts/kills. The briefing it saw: `<data-dir>/.briefing.md`.
3. **Critic rejects**: run it directly — `node -e` with `checkReferences(dir)` from
   `scripts/critic.js`. Remember fenced code blocks are skipped but inline `` `skill/x` ``
   references are checked; a "missing" ref is usually a renamed file with a stale pointer.
4. **Cell failures**: `cells.status='failed'` → the cell's artifacts under
   `<data-dir>/evals/<hash>__<suite>[__model]/` (stream.jsonl, result.json, eval.log). Completed
   cells' artifacts are **pruned** unless the run used `--keep`; the DB rows and the worst-rollout
   `excerpts` survive pruning.
5. **Scoring/gate questions**: replicate with the unit-tested pure functions (`score.js`,
   `strategies/gate.js`, `formulas.js`) rather than re-running evaluations.

## Common mistakes

1. Editing `scripts/*.js` then testing against the still-running old server (see stale-server
   trap). The post-edit hook reminds you, but the fix is on you.
2. Expecting a live loop to pick up code edits — it never will; changes apply to the *next*
   process.
3. Writing "quick" scripts that import `config.js` after setting env too late (paths freeze at
   import) or that write to `mutator.db` while a loop runs (single-writer rule).
4. Adding a control-condition/holdout gate "improvement" — both are deliberately report-only.
5. Breaking run-id stability: anything folded into `deriveRunId` (weights, formula
   canonicalization, strategy defaults) must keep byte-identical output for existing configs, or
   every user's runs stop resuming. `test/runid.test.mjs` guards this — extend it when touching
   identity.
6. Windows PowerShell 5.1 quirks in docs/scripts: no `&&`; here-strings need `'@` at column 0;
   prefer `node <script>` over shell pipelines.
7. Tests must stay spend-free and deterministic — no `claude` invocation, no network. If a change
   can't be tested pure, exercise it via the fakes end-to-end run.
