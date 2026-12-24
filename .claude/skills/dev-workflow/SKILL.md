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
   `fake-mutator` makes scripted improving-then-regressing edits, including a KEPT multi-file
   guide.md split):
   ```sh
   node run.mjs --suite clean-train --val clean-val --holdout clean-test --rounds 6 --replicates 4
   # + the solve phase (off by default for fakes; --solve turns it on):
   node run.mjs --suite clean-train --val clean-val --holdout clean-test --rounds 6 --replicates 4 --solve
   ```
   (`--val` is REQUIRED and must differ from `--suite` — the three-way split train/validation/test
   is the only supported layout; validation ranks + gates, test is on-demand only.)
   Use a throwaway `--data-dir` (e.g. under the scratchpad) when you don't want to pollute `./data`.
   Fake scenario knobs (env): `SKILL_EVAL_FAKE_STRONG_MODEL` (which --model makes fake-claude solve
   bare tasks perfectly; default claude-opus-4-8), `SKILL_EVAL_FAKE_SOLVE_FLAKY_TASK` +
   `SKILL_EVAL_FAKE_SOLVE_PASS_AT` (solve retry path), `SKILL_EVAL_FAKE_SOLVE_FAIL_TASK` (solve
   abort path), `SKILL_EVAL_FAKE_OUTAGE=<file>` (while the file exists every cell ends in an API
   error → outage stop + resume), `SKILL_EVAL_FAKE_ORPHAN=1` (fake-mutator creates an unreferenced notes.md →
   exercises the critic's orphan fix-retry), `SKILL_EVAL_FAKE_REPEAT=1` (fake-mutator repeats an
   identical edit even when asked for another → `duplicate of round K`).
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
  (scoped to its run), never DB access. Contamination boundary — keep it. Nothing about a val/test
  task may be rendered or staged (`test/leakage.test.mjs`), and `agents/claude-mutator.mjs` confines
  the agent to its container by permission rules (`SKILL_EVAL_MUTATOR_PERMISSIONS=bypass` turns that off).
- **Prefer existing seams** over new fields/flags: e.g. multi-parent merge is repeated `--ref`
  dirs + `attempts.ref_hashes`, not a new schema concept; the solve phase and the meta-skill
  update both reuse the mutator-model config. Before adding a knob, check whether an existing one
  already expresses the idea.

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
   exited N`, critic complaints, `duplicate of round K`, or the gate's reading. A `mutate exited 1` note
   that names `SKILL_EVAL_MUTATOR_PERMISSIONS` means the CLI refused the agent's edits. Every gated row carries `verdict WIN|TIE|LOSS`
   with Δ, SE, task count and noise band (`strategies/gate.js`). TIE is kept but proves nothing; LOSS
   names what it lost to: the incumbent, or `the best kept skill so far` (the anchor against drift).
   A branching sibling says `not selected: sibling cN scored higher`; a population child says how it
   placed in the pool, plus its verdict vs its own parent.
2. **Mutator transcript**: `<data-dir>/mutator-work/round-N/mutate.log` — live-streamed, so it
   survives timeouts/kills (stores predating the container layout: `round-N.mutate.log`). The
   briefing it saw: `<data-dir>/.briefing.md` (also staged as `round-N/briefing.md`). `round-N.retry` is the
   second try after a duplicate, `round-N.fix1` the repair after a critic complaint.
3. **Critic rejects**: run it directly — `node -e` with `checkReferences(dir, { parentDir })` from
   `scripts/critic.js` (`describeProblem` words each one; problems the parent already had are skipped).
   Kinds of complaint: broken pointers (a "missing" ref is usually a
   renamed file with a stale pointer), `orphan` (a file not reachable from SKILL.md through any
   reference chain — chains via other .md files count), and `reserved-name` (top-level `eval`/
   `skill-building`, `.git`/`node_modules` anywhere — the snapshot silently drops these), and content
   that can only lose: `frontmatter`, `empty-body`, `too-large` (a sanity limit), `binary`,
   `container-path` (points at `../evidence/` etc., which the build agent never has), `syntax`
   (a .json/.js/.py that does not parse; checked without running it). Fenced
   code blocks are skipped but inline `` `skill/x` `` references are checked. (Benchmark-specific
   content — hardcoded harness file names, formats, eval conditions — is NOT critic-checked by
   design; it is steered by prompt only: the briefing tail + the authoring guide's generality
   sections.)
4. **Cell failures**: `cells.outcome` says why (`SELECT outcome, COUNT(*) FROM cells WHERE eval_id=… GROUP
   BY 1`). `failed` always means the environment (`infra-*`); a cell the agent ruined is `complete` with
   a low score. For the detail → the cell's artifacts under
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
