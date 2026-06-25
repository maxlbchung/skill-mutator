# Skill Mutator — Design v2: absorb the evaluator, own the data and the site

The mutator stops *importing* skill-eval and instead *contains* a lean, **stateless** copy of its
evaluation core. All persistence (one database), all bookkeeping (history, lineage, logs), and the
dashboard ("the site") move into skill-mutator. skill-eval becomes upstream we occasionally re-sync
copied mechanics from — it is no longer a runtime dependency.

> Supersedes the import-and-read-skill-eval architecture in [README](./README.md). Prior design notes:
> [mutation-design.md](./mutation-design.md), [design.md](./design.md).

## Table of contents

1. [Why v2](#1-why)
2. [Goals & non-goals](#2-goals)
3. [Target architecture](#3-arch)
4. [Part A — the stateless evaluation core](#4-eval)
5. [Part B — the unified database](#5-db)
6. [Part C — the dashboard ("the site")](#6-site)
7. [Part D — sandboxing the agents](#7-sandbox)
8. [New file layout](#8-layout)
9. [Changes to the existing mutator modules](#9-changes)
10. [Implementation sequencing](#10-seq)
11. [Verification plan](#11-verify)
12. [Risks & mitigations](#12-risks)
13. [Rejected alternatives](#13-rejected)
14. [Open decisions](#14-open)

---

## 1. Why v2 <a id="1-why"></a>

The current mutator drives skill-eval as a library and reads its `index.db`. Now that the optimizer
has dropped **control**, **regimes**, and the **train/test gate**, it uses ~40% of skill-eval and
fights the other 60%:

- it reads skill-eval's schema and once mirrored its baseline-fill logic;
- it still **pays for control cells** at round 0 (skill-eval requires the control condition) even
  though the scorer ignores them, and drags the regime/baseline/reindex/retention machinery along;
- its own state is split across `history.json`, the `genomes/` tree, and skill-eval's `index.db` —
  three stores, no single place to query a run;
- the dashboard belongs to skill-eval and shows an eval-centric (skill-vs-control) view, not the
  optimization story.

v2 makes skill-mutator self-contained: a **stateless evaluator** (`evaluate(skill, suite) →
cellResults[]`) it owns, a **single SQLite database** holding eval results + history + lineage, a
**mutator-native dashboard**, and a **swappable sandbox** around the agents that run untrusted code.
The canonical skill-eval stays pristine; we own a small fork of its cell-running mechanics.

---

## 2. Goals & non-goals <a id="2-goals"></a>

**Goals**
- A stateless evaluation core inside skill-mutator: given a skill folder + a suite, run the cells and
  **return** per-cell results; write no database of its own.
- One SQLite database, owned by the mutator, holding: eval results, the change history, and genome
  lineage. `history.json` is retired into tables.
- A mutator dashboard served by skill-mutator over the unified DB, with a rich **live overview** (a
  tree/timeline of the run with per-stage progress and detail popups).
- A **swappable sandbox** wrapping the agents that execute semi-trusted code (build, grader, mutator).
- No dependency on a separate skill-eval checkout at runtime.

**Non-goals**
- Re-introducing control / regimes / the train-test gate (held-out stays report-only; control is an
  optional evaluator capability, off by default).
- Storing genome *file trees* in the DB (they stay content-addressed folders, referenced by hash).
- Modifying the canonical skill-eval. We copy mechanics; we don't edit upstream.
- Building our own sandbox primitive — we wrap an existing one (Omnigent / Omnibox).
- A trust-detection / multi-tier ladder — one config switch (`sandbox: none | omnigent`), applied to
  every agent spawn. No classifying suites as "trusted".
- **Cross-OS support.** This is a Windows-only research tool. The standing mode (`sandbox: "none"`)
  runs natively on Windows; the optional `omnigent` mode runs the app inside WSL2. Portability is not a
  goal (typical for research code — one documented environment beats three half-tested ones).

---

## 3. Target architecture <a id="3-arch"></a>

```
  skill-mutator/  (self-contained)
  ┌─ loop.js ──────────────────────────────────────────────────────────────────┐
  │  hill-climb: mutate -> commit genome -> evaluate -> score -> keep/reject     │
  │     │                 │                    │           │                     │
  │  mutate.js        genome.js          eval/evaluate.js  score.js (reads DB)    │
  │  (1 agent)     (content-address)      (STATELESS core)   │                    │
  │     │                                       │            │                    │
  │     └──────────────── writes ──────────────►│◄── reads ──┘                    │
  ├─ db.js  (ONE SQLite file) ──────────────────┴────────────────────────────────┤
  │   runs · attempts(history) · evaluations · cells · tests · genomes            │
  ├─ server.js + webpages/  ("the site": live tree/timeline + drill-down) ───────┤
  ├─ sandbox/  (swappable launcher: "none" bare process | "omnigent" Omnibox) ────┤
  │   wraps the build agent, the grader, and the mutator agent                    │
  └──────────────────────────────────────────────────────────────────────────────┘
     genomes/<hash>/   (content-addressed skill folders, on disk)
```

The evaluator is a pure-ish function (it spawns build/grader processes and touches transient cell
dirs, but persists nothing). The loop calls it, gets rows back, and writes them to the DB. Every agent
spawn goes through a launcher that is either a bare process (`sandbox: none`) or Omnibox
(`sandbox: omnigent`).

---

## 4. Part A — the stateless evaluation core <a id="4-eval"></a>

Lives under `scripts/eval/`. **Copied verbatim** (stable, battle-tested mechanics — low churn):

| File (from skill-eval) | Role | Notes |
|---|---|---|
| `supervisor.js` | spawn `claude -p`, process-tree kill, result-grace detection | honors `SKILL_EVAL_CLAUDE_BIN`; spawn routed through the sandbox launcher (§7) |
| `stream-metrics.js` | parse the 4 token counts + steps from `--output-format stream-json` | unchanged |
| `prompts.js` | `assemblePrompts`, frontmatter parsing, `parseEvalMd` | unchanged |
| `suite.js` | `loadSuite` (suite.md + tasks.jsonl) | unchanged |
| `runner.js` | grader spawn + `validateResultJson` | extracted from `eval-runner.js` (drop its `db.ingestTests`); grader spawn also routed through the sandbox launcher |
| `snapshot.js` | `hashTree`, `copyTree`, `skillExclude`, cell layout, prompt write | extracted from `session.js` (drop all `db.*` + regime reuse + immutable-session semantics) |
| `cells.js` | `cells()`, `cellDirName`, `replicateWidth` | from `config.js` |
| `cost.js` | `cellCost`, `cellMeanScore`, `cellEffort` + pricing weights | from `metrics.js`; pricing comes from the mutator config |

**Rewritten** — the thin orchestrator that replaces `prepareSession`/`runBuilds`/`runTests` minus all
DB writes:

```js
// scripts/eval/evaluate.js
// Run ONE skill against ONE suite and RETURN results. No DB, no kept sessions, no control, no regimes.
//   opts: { model, replicates, concurrency, maxTurns, pricing, conditions=['skill'],
//           workDir, launcher, onCell }
// Returns: { skillHash, suiteId, split, cells: [{ task, replicate, condition,
//            score_sum, total, input_tokens, cache_creation_tokens, cache_read_tokens,
//            output_tokens, steps, status, tests:[{name,score}] }] }
export async function evaluate(skillDir, suiteDir, opts) { … }
```

Internals, reusing the copied mechanics:
1. `snapshot.js`: snapshot the skill (→ `skillHash` via `hashTree`); `suite.js`: load the suite. Lay
   out a **transient** cell dir per `(task × replicate)` under `opts.workDir` (skill condition → copy
   `./skill/` + the task's input files; assemble + write the skill prompt).
2. Builds, capped at `opts.concurrency`: per cell spawn the build agent **through `opts.launcher`**
   (§7); `parseStreamMetrics` → tokens/steps. `status='failed'` if no result.
3. Tests: per built cell spawn the suite runner through the launcher; `validateResultJson` →
   `{score_sum,total,tests}`; else `status='failed'`.
4. Fire `opts.onCell(cellResult)` as each settles (lets the loop write live progress to the DB — §6).
5. Return the assembled `cells[]`; delete `opts.workDir` unless `keep`.

**What is deliberately gone:** `db.js`, `reindex.js`, `retention.js`, `reconcileAbandoned`, the
regime/baseline reuse and `regimeBaseline`/`baselineDefaults`, immutable session dirs as truth. The DB
(§5) is the only persistence; a crash mid-evaluate leaves no `evaluations` row → re-evaluate on resume.

**Control as an option, not a default.** A cell is "skill" or "control" purely by whether `./skill/`
is copied in. `conditions` defaults to `['skill']`; the loop never asks for control. The dashboard may
request a one-off `['skill','control']` evaluation for a diagnostic delta, off the hot path.

---

## 5. Part B — the unified database <a id="5-db"></a>

One SQLite file (`<DATA_DIR>/mutator.db`) via `node:sqlite`, owned by `scripts/db.js`. Replaces
skill-eval's `index.db` **and** `history.json` **and** the implicit genome lineage. Single writer (the
serial loop) → no concurrency story beyond WAL.

```sql
CREATE TABLE runs (                         -- one mutation run
  id TEXT PRIMARY KEY, suite TEXT, holdout TEXT, model TEXT, mutator_model TEXT,
  replicates INTEGER, weights_json TEXT, seed_hash TEXT, ref_cost REAL, ref_steps REAL,
  status TEXT, created_at TEXT, ended_at TEXT);

CREATE TABLE attempts (                     -- the change history (was history.json)
  run_id TEXT, round INTEGER, candidate_hash TEXT, parent_hash TEXT,
  summary TEXT, reasoning TEXT,
  eval REAL, cost REAL, steps REAL, composite REAL,
  d_eval REAL, d_cost REAL, d_steps REAL, d_composite REAL,
  accepted INTEGER, note TEXT, created_at TEXT,
  PRIMARY KEY (run_id, round));

CREATE TABLE evaluations (                  -- one (genome, suite) evaluation (was a "session")
  id TEXT PRIMARY KEY, genome_hash TEXT NOT NULL, suite_id TEXT, split TEXT,
  model TEXT, replicates INTEGER, status TEXT, created_at TEXT);
CREATE INDEX idx_eval_genome ON evaluations(genome_hash, suite_id);

CREATE TABLE cells (                        -- per (evaluation, task, replicate) (was cell_metrics)
  eval_id TEXT NOT NULL, task TEXT NOT NULL, replicate INTEGER NOT NULL, condition TEXT DEFAULT 'skill',
  score_sum REAL, total INTEGER,
  input_tokens INTEGER, cache_creation_tokens INTEGER, cache_read_tokens INTEGER, output_tokens INTEGER,
  steps INTEGER, status TEXT,              -- pending | building | grading | complete | failed
  PRIMARY KEY (eval_id, condition, task, replicate));

CREATE TABLE tests (                        -- per-test scores, for drill-down (was test_results)
  eval_id TEXT NOT NULL, task TEXT, replicate INTEGER, condition TEXT DEFAULT 'skill', name TEXT, score REAL,
  PRIMARY KEY (eval_id, condition, task, replicate, name));

CREATE TABLE genomes (                      -- content-addressed lineage (folder at genomes/<hash>/)
  hash TEXT PRIMARY KEY, parent_hash TEXT, created_at TEXT);
```

**Writers/readers on the `Db` class:** `startRun`/`finishRun`; `recordAttempt`/`setAttemptOutcome`;
`insertEvaluation → evalId`; `insertCells`/`insertTests` (one transaction → atomic evaluation);
`updateCellStatus(evalId, task, replicate, status)` (the `onCell` live hook); `completeEvaluation(genomeHash,
suiteId) → evalId|null` (resume primitive); `cellsFor(evalId)` (what `score.js` reads); `insertGenome`;
lineage CTE over `parent_hash`; dashboard readers `listRuns`/`attemptsFor`/`evaluationsFor`/`rollup(evalId)`.

`score.js` reads `db.cellsFor(evalId)`; the loop, after `evaluate()`, does
`evalId=insertEvaluation(...); insertCells(evalId, result.cells)` then scores from `evalId`.
**history.js is deleted** — entries become `attempts` rows; `renderForAgent` reads `db.attemptsFor`.

---

## 6. Part C — the dashboard ("the site") <a id="6-site"></a>

A zero-dep Node HTTP server (`scripts/server.js`, adapting skill-eval's `server.js` pattern) serving a
static SPA (`scripts/webpages/`) + a JSON API over `mutator.db`. Launched by `run.mjs --serve`.

**Live overview — a tree/timeline of the run (the centerpiece).** Instead of a flat table, render the
whole run as a graph of **nodes = rounds (genomes)**:

- **Layout:** a **timeline** (rounds left→right) and a **lineage tree** (parent→child via
  `genomes.parent_hash`), toggle between them. The **kept path** (the incumbent chain) is highlighted;
  rejected branches dimmed.
- **Each node is a card with per-stage progress**, reflecting where that round is *right now*:
  1. **Mutation** — the agent making the change (started → editing → produced `{summary, reasoning}`);
     turns used / elapsed.
  2. **Critic** — reference-integrity check (pass / fail, with the broken ref).
  3. **Build ("skill usage")** — the evaluation's cells building: a mini grid of `task × replicate`
     cells, each climbing (tokens / steps) as the skill is exercised. Progress = built / total.
  4. **Grading** — cells being graded: a running tally of tasks scored, the eval score filling in.
  5. **Score & verdict** — eval / cost / steps / composite + KEEP/REJECT with per-metric deltas.
  - The node header shows the live headline, e.g. `round 4 · grading 7/18 · eval 0.71 so far`.
- **Detail popups / drawers.** Click a node → a drawer; click a stage → a focused view:
  - **Mutation** → the change **diff** (incumbent → candidate) + the agent's reasoning.
  - **Build cell** → that cell's live stream (tokens, steps, current activity); on failure, the error log.
  - **Grading** → per-task / per-test scores (`tests`), the grader's stdout/detail.
  - **Score** → the composite breakdown vs the incumbent.

**Other views:** an **optimization curve** (composite/eval/cost/steps per round), the **change log**
(`attempts` rendered), and the **held-out gap** panel.

**Data + liveness.** Everything renders from `mutator.db` (`attempts`/`evaluations`/`cells`/`tests`)
plus live cell status: the evaluator's `onCell` callback drives `db.updateCellStatus`
(`pending → building → grading → complete`), so the page shows progress by **polling** the DB (~1 s) —
start here. Real-time per-cell token climb (tailing `stream.jsonl` via SSE/WebSocket) is the v2.1
upgrade. **API:** `/api/runs`, `/api/run/:id` (attempts + curve + live), `/api/genome/:hash` (lineage),
`/api/eval/:id` (rollup), `/api/cell/:evalId/:task/:rep` (live stream), `/api/config`. **Aesthetic:**
port `app.css` from skill-eval; the SPA logic is new (runs/lineage/live), not a port of its `app.js`.

---

## 7. Part D — sandboxing the agents <a id="7-sandbox"></a>

**Who needs it, and why.** Three roles execute semi-trusted code under
`--dangerously-skip-permissions`:

- **Build agent** (per cell) — runs the *skill under evaluation* in the cell cwd, executing arbitrary
  commands: LLM-authored skill output, benchmark repos (e.g. SWE-bench clones), and author graders all
  run. The main risk surface.
- **Grader** (per cell) — runs author-written grading code on the deliverable.
- **Mutator agent** (`claude-mutator`) — edits skill files with file tools; as we found, it is *not*
  hermetically isolated and could roam the filesystem to read the eval suite / answer keys
  (contamination) or touch anything. Sandboxing it = contamination control + containment.

**The seam (already there).** The evaluator spawns the build agent via `supervisor.js`
(`SKILL_EVAL_CLAUDE_BIN`), the grader via `runner.js`, and the mutator via the mutate bin
(`SKILL_EVAL_MUTATOR_BIN`). All three are **swappable launchers**. A sandbox is a thin wrapper that
takes the same args and runs the same command inside the chosen isolation, with the cell cwd (or the
genome copy) bind-mounted and results read back from files. **No change to `evaluate()`/loop logic —
only what "run this command" means.** Implement as `scripts/sandbox/{none,omnibox}.js` behind one
interface — `run(cmd, args, { cwd, env, timeoutMs, egress }) → { code, ... }` — selected by
`config.sandbox`; the evaluator/runner/mutate take the resulting `launcher`.

**Two modes, one config switch — no trust detection.** We do **not** classify a suite/skill as
"trusted" vs "untrusted" and switch isolation accordingly — that detection is guesswork, wrong in both
directions (a benign-looking suite can `rm -rf`; a scary-looking one can be fine). There are exactly
two modes, picked by config, applied uniformly to every agent spawn:

- **`sandbox: "none"`** (default) — bare processes (today's behavior: separate cwd + process-tree
  kill). The right choice for a single-researcher tool on **skills and suites you authored and trust**.
  Contamination (an agent reading the answer keys) is closed structurally by *layout*: the genome copy
  excludes `eval/`, and the suite's `truth`/answer files live outside any cell cwd, so the build/grader
  cwd simply doesn't contain them. This is expected to be the standing mode.
- **`sandbox: "omnigent"`** — every agent spawn (build, grader, mutator) wrapped in Omnigent's Omnibox.
  Reach for it only when you need *structural* isolation — e.g. running untrusted benchmark code you
  didn't write, or a publishable "the optimizer provably never touched the test data" guarantee.

`config.json` carries `{ "sandbox": "none" | "omnigent", … }`; `scripts/sandbox/index.js` returns the
matching launcher and the evaluator/runner/mutate spawn through it; `run.mjs --sandbox omnigent` flips
it per run.

**Why Omnigent is the hardened mode (it's the least code).** The decision was made on *build effort*,
not feature fit. Omnigent is a product whose whole job is wrapping a coding agent, so our launcher is
just a CLI shell-out — `omnibox.js` builds `omnibox run --bind <cwd> --allow-net <hosts> -- <cmd>
<args>`, spawns it, and pipes stdout/stderr back: **tens of lines**, the same shape as `none.js`. All
the hard isolation work (FS confinement via bubblewrap+seccomp, the credential proxy that lets the
agent *use* but never *read* the API key, default-deny egress) lives *inside* Omnigent — we write none
of it. Its cost is **setup/ops, not code**: install Omnigent and, on a Windows host, stand up WSL2.
The rejected native alternative (Windows AppContainer + Job Object) is the opposite trade — native and
no-WSL, but **the hardest code in the project** (no Node API → a native addon or helper `.exe` doing
`CreateAppContainerProfile` / capability-SID ACLs / `STARTUPINFOEX`). For a research tool, offloading
the hard isolation logic to someone else's product beats owning hundreds of lines of Win32 glue.

**Windows deployment — run the whole app in WSL2 (for `sandbox: "omnigent"`).** Omnibox's isolation is
Linux-native, so on Windows the simple, fast path is to run the *entire* mutator (loop, DB, genomes,
dashboard, sandbox) **inside WSL2** rather than keep the orchestrator on Windows and marshal files
across the boundary per cell. Then:
- there is **no per-cell file extraction** — the agent's heavy I/O, the grader's `result.json`, and the
  orchestrator's read of it are all native Linux ext4 (no slow 9P/drvfs, no `wslpath` translation);
- the agent's stdout stream (token/step metrics) returns over the normal child-process pipe — no
  filesystem crossing;
- **the dashboard just works from Windows**: WSL2 auto-forwards localhost, so the server on `:PORT`
  inside WSL2 is reachable at `localhost:PORT` in the Windows browser;
- you reach in from Windows only to *inspect* a genome/DB on demand, via `\\wsl.localhost\<distro>\…`.
The alternative — Omnibox **cloud host** (Modal/Daytona) — drops WSL entirely and returns results over
Omnigent's runner channel; better for scaling a large run off the laptop, heavier setup for a laptop run.

**This is a Windows-only research tool — cross-OS is a non-goal (§2).** The WSL2 path above is *not*
about portability; it exists only because Omnibox's isolation is Linux-native. With the standing
`sandbox: "none"` mode there is no WSL and no Linux — it runs natively on Windows.

**Windows gotchas (`sandbox: "none"`):** file locks block `rmSync` cleanup of cell dirs (retry w/
backoff); **`MAX_PATH`** (keep `workDir` shallow + truncate the genome-hash in cell-dir names — also
the fix for the spawn bug we hit); Defender scanning every cell file can dominate wall-clock (exclude
the data dir). `--dangerously-skip-permissions` **is** the danger — `none` has no guardrail beyond
layout, so only run skills/suites you trust; switch to `omnigent` for anything else.

---

## 8. New file layout <a id="8-layout"></a>

```
skill-mutator/
  run.mjs                       launcher (adds --serve; drops SKILL_EVAL_HOME plumbing)
  config.json                   merged: mutator knobs + pricing/maxTurns/concurrency + sandbox block
  scripts/
    eval/
      evaluate.js               NEW thin stateless orchestrator -> cellResults[]
      supervisor.js  stream-metrics.js  prompts.js  suite.js   (copied verbatim)
      runner.js                 grader spawn + validateResultJson (from eval-runner.js)
      snapshot.js               hashTree/copyTree/skillExclude/cell-layout (from session.js)
      cells.js  cost.js         cell list + cost/score helpers (from config.js / metrics.js)
    sandbox/
      index.js                  picks the launcher from config.sandbox; exposes run(cmd,args,opts)
      none.js  omnibox.js       "none" (bare process) | "omnigent" (Omnibox wrap)
    db.js                       NEW single SQLite store (runs/attempts/evaluations/cells/tests/genomes)
    genome.js                   genome store (imports hashTree from ./eval/snapshot.js)
    score.js                    composite, reading db.cellsFor()
    mutate.js  critic.js        unchanged (mutate spawn now routed through the sandbox launcher)
    loop.js                     driver: evaluate() -> db inserts -> score -> attempts
    server.js                   NEW dashboard server
    webpages/                   NEW dashboard SPA (live tree/timeline + drill-down; ported app.css)
  fakes/                        fake-claude, fake-mutator, claude-mutator (unchanged)
  demo/                         seed skill + suites (unchanged)
  REMOVED: scripts/skill-eval.js (adapter), scripts/eval.js, scripts/history.js
```

`config.json` gains: `pricing { weights, inputPerMTok }`, `maxTurns`, `concurrency`, and a `sandbox`
setting — `"none"` or `"omnigent"` — plus the Omnigent options when on (`{ sandbox: "omnigent",
omnigent: { egress:[…], host: "local" | "modal" | "daytona" } }`). No `matrix` (single model + replicates).

---

## 9. Changes to the existing mutator modules <a id="9-changes"></a>

- **`scripts/skill-eval.js`** — deleted. Nothing imports skill-eval at runtime.
- **`scripts/eval.js`** — deleted; replaced by `eval/evaluate.js` + the loop's DB inserts.
  `completeSessionFor` → `db.completeEvaluation`.
- **`scripts/history.js`** — deleted; entries become `attempts` rows; `renderForAgent` reads
  `db.attemptsFor` (same briefing text).
- **`scripts/genome.js`** — `hashTree`/`SNAPSHOT_EXCLUDE` now from `./eval/snapshot.js` (single source
  again — no more "replica of skill-eval").
- **`scripts/score.js`** — `rawScores` reads `db.cellsFor(evalId)`; `cellCost`/`cellMeanScore` from
  `./eval/cost.js`. Same composite math.
- **`scripts/loop.js`** — replace `runEvalSession`/`completeSessionFor` with `evaluate()` +
  `db.insertEvaluation/insertCells`; `recordVariant`/history → `db.recordAttempt`; pass `onCell` for
  live status; pass the chosen `launcher`. `reconcileAbandoned` and pin-baseline logic are gone.
- **`mutate.js` / `critic.js`** — unchanged, except the mutate spawn is routed through the sandbox
  launcher (the mutator agent is isolated by policy).
- **`run.mjs`** — drop `SKILL_EVAL_HOME`; add `--serve`; keep the `SKILL_EVAL_CLAUDE_BIN` /
  `SKILL_EVAL_MUTATOR_BIN` seams (copied supervisor + mutate bins still use them).

---

## 10. Implementation sequencing <a id="10-seq"></a>

Each step is independently verifiable with the fakes (zero spend).

```
1  Copy mechanics      scripts/eval/{supervisor,stream-metrics,prompts,suite}.js verbatim;
                       extract runner.js + snapshot.js + cells.js + cost.js.
2  evaluate()          scripts/eval/evaluate.js: stateless run -> cellResults[]; verify parity with today's
                       fake-claude numbers. Route spawns through a launcher param (default "none").
3  db.js               unified schema + writers/readers; atomic insertEvaluation/insertCells; updateCellStatus;
                       completeEvaluation; recordAttempt; cellsFor; rollup.
4  Rewire score+genome score.js -> db.cellsFor; genome.js -> snapshot.hashTree. Assert genome hash parity
                       (== existing genomes) so dedup/resume still line up.
5  loop.js             evaluate -> db inserts -> score -> attempts; resume via completeEvaluation; onCell live
                       status; delete skill-eval.js / eval.js / history.js. Dry run == today's output.
6  server.js + SPA     dashboard over mutator.db: the LIVE tree/timeline (nodes × stages + popups),
                       optimization curve, change log, lineage, drill-down. Poll-the-DB liveness first.
7  sandbox/            launcher interface + "none" (bare process, default) and "omnigent" (Omnibox wrap,
                       all spawns) behind one config switch. No trust detection.
8  run.mjs + config    --serve; drop SKILL_EVAL_HOME; config gains pricing/maxTurns/concurrency/sandbox.
9  Re-sync note        document which scripts/eval/* files are copied-from-skill-eval + upstream paths.
```

Order: 1→2→3→4→5 (self-contained loop), then 6 (site) + 7 (sandbox) + 8 in parallel.

---

## 11. Verification plan <a id="11-verify"></a>

- **Parity (key check).** After step 5, a dry run reproduces today's numbers — seed eval 0.928, the
  same KEEP/cost-KEEP/REJECT sequence, the same champion hash. Genome hashes must be byte-identical
  (proves the copied `snapshot.js` matches skill-eval's hashing).
- **Stateless evaluator.** `evaluate()` returns rows and leaves no DB; killing mid-evaluate leaves no
  `evaluations` row → resume re-evaluates; an already-evaluated genome is skipped.
- **Single DB.** One `mutator.db` holds everything; no `history.json`, no skill-eval `index.db`;
  `attempts` reproduces the old ledger exactly.
- **Dashboard / live.** Against a dry run, the live tree/timeline shows mutation → critic → build →
  grading → score advancing per node, with working drill-down popups; the optimization curve + change
  log + lineage render; cell status transitions `building → grading → complete` are visible.
- **Sandbox.** With `sandbox: "omnigent"`, a cell runs inside Omnibox and scores **identically** to
  `sandbox: "none"` (same `result.json` read back through the bind-mount); a denied-egress test confirms
  the network allow-list; the build agent runs with the placeholder credential (never the real key); a
  forced-fail sandbox fails *one cell*, not the run.
- **No skill-eval at runtime.** Rename the skill-eval checkout and the dry run still passes.
- Real-cost (`--real`) + true untrusted-suite sandboxing are out of scope here; called out explicitly.

---

## 12. Risks & mitigations <a id="12-risks"></a>

- **Fork divergence (main cost).** The copied cell-runner won't get skill-eval's future fixes (the
  `MAX_PATH`/spawn issue, process-tree kill, stream-json edges live here). → keep `scripts/eval/*` a
  *small, verbatim* copy with a header noting upstream path + commit; fix the `MAX_PATH` issue while
  copying (shallow `workDir`, truncated hash in cell-dir names).
- **Hashing drift.** `snapshot.js` diverging from skill-eval's `hashTree`/exclude breaks dedup/resume.
  → step 4 asserts hash parity against existing `genomes/`.
- **Sandbox latency/complexity.** Omnibox adds per-cell cold-start and is Linux/macOS-native (WSL2 or
  cloud host on Windows). → `sandbox: "none"` stays the default; `"omnigent"` is one opt-in flip, so the
  cost is incurred only when you ask for it. No tier ladder to maintain.
- **Losing files-are-truth recovery.** The v2 evaluator keeps no rebuildable session truth. →
  acceptable: evaluations are atomic, genomes are immutable + content-addressed, the DB is the single
  source; a lost DB just means re-evaluating (genomes survive). `--keep` retains cell dirs for debugging.
- **Pricing config.** `cellCost` needs `pricing` in the mutator config. → copy skill-eval's block;
  validate on load.
- **Live-view scope creep.** The tree/timeline SPA is the biggest chunk. → ship poll-the-DB nodes +
  stage bars + popups first; defer real-time token streaming (SSE) to v2.1.

---

## 13. Rejected alternatives <a id="13-rejected"></a>

- **Keep importing skill-eval + read its `index.db`** (today). Reads its schema, pays for control
  cells, splits state across three stores. The thing we're replacing.
- **Db-shim** (hand skill-eval a Db that writes into `mutator.db`). No fork (~1 day) but inherits its
  full model — still runs control cells, still thinks in sessions/regimes. Storage redirect, not the
  simplification.
- **Fork the *whole* skill-eval and strip it.** Carries the full surface (dashboard, regimes, reindex,
  retention) just to delete most of it. We copy only the cell-running mechanics.
- **Store genome file-trees as DB blobs.** Awkward; content-addressed folders already work.
- **Build our own sandbox primitive.** Reinventing bubblewrap/Job Objects. We wrap an existing one.
- **Native Windows AppContainer (+ Job Object) as the hardened mode.** Native and WSL-free, but no Node
  API → a native addon / helper `.exe` doing `CreateAppContainerProfile` + capability-SID ACLs +
  `STARTUPINFOEX`: the most, and fiddliest, code in the project, to gain isolation Omnigent already
  packages. Rejected on build effort — Omnigent's launcher is a tens-of-lines CLI shell-out, its cost
  is one-time WSL2 setup, not maintained code.
- **A native `jobobject` / middle-tier launcher.** Resource caps + clean kills but no file isolation
  (the property we actually want), so it doesn't satisfy the contamination case. Not worth a third mode.
- **Trust-detection to auto-pick a tier.** Unreliable heuristic; replaced by one explicit config switch.

---

## 14. Open decisions <a id="14-open"></a>

1. **Cell artifacts** — transient (delete after results) by default, or keep under
   `<DATA_DIR>/evals/<hash>__<suite>/` for debugging + the live drill-down? (Lean: keep for the active
   run, prune completed; `--keep` retains all.)
2. **Control as a dashboard feature** — ship the optional `['skill','control']` diagnostic + a
   skill−control panel now, or defer? (Lean: defer; the evaluator supports it, the UI waits.)
3. **Live-ness** — poll-the-DB (~1 s, simple) vs. tail `stream.jsonl` per cell (real-time, SSE). (Lean:
   poll first, SSE in v2.1.)
4. **Multi-run DB** — one `mutator.db` accumulates many runs so the dashboard can compare them; use
   `--data-dir` to separate experiments. (Lean: yes, accumulate.)
5. **Omnigent host** — when `sandbox: "omnigent"`, run Omnibox locally under **WSL2** or offload cells
   to a **cloud sandbox host** (Modal / Daytona)? (Lean: prototype WSL2-local first for control;
   evaluate cloud for scaling the hot loop and dodging the Windows `MAX_PATH`/Defender gotchas.)
```
