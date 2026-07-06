# Skill Tester — The Mutation Loop (design v3 §9, implementation spec)

The concrete build-out of the **mutator** sketched in [design-v3 §9](./design-v3.md#9-mutation). v3 carried
the tester to the very edge of the mutator — `skill_hash`, `parent_hash`, `task_hash`, `split`,
`session_tasks`, and per-`(model, task_hash)` control reuse are all already in the schema and code, so
the mutator is a **purely additive layer**: two new tables, one content-addressed `genomes/` dir, two
new modules (fitness + mutate), a thin refactor of `run.js`, and a loop driver. **No shipped table or
contract is reshaped.**

> Read [design-v2](./design-v2.md) and [design-v3](./design-v3.md) first. This doc assumes their
> vocabulary: `skill_hash`/`eval_hash`/`task_hash`, the regime/baseline machinery, COST/EFFORT, the
> `result.json` contract, the train/test wall, and the §-references point at **v3** unless prefixed.

---

## Table of contents

1. [Why — the loop and what it proves](#1-why)
2. [What is already in place (the seams)](#2-seams)
3. [Architecture & data flow](#3-arch)
4. [Dependency A — two disjoint suites (the prerequisite)](#4-suites)
5. [Dependency B — genome store + `variants`/`queue` schema](#5-schema)
6. [Dependency C — evaluate-by-hash (`runSession` refactor)](#6-runsession)
7. [Dependency D — fitness: delta, CI, non-inferiority, selection](#7-fitness)
8. [Dependency E — the mutate step](#8-mutate)
9. [Dependency F — the loop driver, queue & promotion gate](#9-loop)
10. [Dashboard & reporting deltas](#10-dashboard)
11. [Configuration deltas](#11-config)
12. [Implementation sequencing](#12-sequencing)
13. [The execution harness (workers, queue, budget, resume)](#13-harness)
14. [Agent orchestration (mutator, critic, build agents)](#14-orchestration)
15. [Sandboxing on Windows](#15-sandbox)
16. [Invariants & rules](#16-invariants)
17. [Verification plan](#17-verify)
18. [Rejected alternatives](#18-rejected)

---

## 1. Why — the loop and what it proves <a id="1-why"></a>

The mutator searches skill space for a variant that is **cheaper at no loss of capability** — formally:

```
   fitness:  minimize COST   subject to   mean score statistically NON-INFERIOR to the incumbent,
             computed ONLY over split='train' sessions.
```

It never trusts a single noisy run (point-equality is banned, v2 §15), and it never optimizes an
**absolute** benchmark number (contamination + scaffold inflate both arms — v3 §2). The reported claim is
always the within-session **`skill − control` delta with a confidence interval**, and meaningfulness is
proven by the **generalization gap**: a promoted variant must hold its delta on a **disjoint test suite
the selection step never reads**.

```
   Δ_select  = skill − control   on the train suite the mutator optimized
   Δ_holdout = skill − control   on the disjoint test suite it never saw

   Δ_select ≈ Δ_holdout > 0   →  transferable capability captured        ✅ promote
   Δ_select ≫ Δ_holdout ≈ 0   →  overfit to the train tasks (artifact)   ❌ reject
```

---

## 2. What is already in place (the seams) <a id="2-seams"></a>

| Seam | Where | The mutator uses it for |
|------|-------|--------------------------|
| `sessions.skill_hash` | v2 | identity of the evaluated variant (== `variants.hash`) |
| `sessions.parent_hash` | v3 §5 (`session.js` `opts.parentHash`) | lineage edge `child.parent_hash = parent.skill_hash` |
| `sessions.split` (`train`/`test`/`dev`) | v3 §4 (`suite.js`) | the held-out wall — a query filter |
| `session_tasks.task_hash` + `db.regimeBaseline(taskHash, model)` | v3 §6 (`db.js`) | **per-task control reuse** — a generation pays *skill cells only* |
| immutable, append-only `sessions` | v2 | repeat-eval accretion → tighter variance per `skill_hash` |
| continuous `result.json` scores (partial credit) | v2 §8 | gradient on every eval → non-inferiority converges (v3 §8) |
| `hashTree(dir)` (content hash) | `session.js` | content-addressing `genomes/<hash>/` |
| `cellCost(row, cfg)` (query-time COST) | `metrics.js` | the minimization objective |
| `SKILL_EVAL_DATA_DIR` / `SKILL_EVAL_CLAUDE_BIN` seams | `config.js` / `supervisor.js` | isolated, zero-cost verification |

**Nothing in this list is re-implemented.** The mutator is the consumer that finally makes these
load-bearing.

---

## 3. Architecture & data flow <a id="3-arch"></a>

```
  ┌─ 1. SELECT ────────────────────────────────────────────────────────────────┐
  │  fitness over split='train': among variants whose mean score is             │
  │  NON-INFERIOR to the incumbent, pick the lowest COST. Variance from          │
  │  (task × replicate) cells + repeat sessions of the same skill_hash.          │
  ├─ 2. MUTATE ────────────────────────────────────────────────────────────────┤
  │  LLM applies a mutation_op to the parent genome → child genome written to    │
  │  genomes/<childHash>/ ; a variants row records (hash, parent_hash, op, seed).│
  ├─ 3. EVALUATE on TRAIN ─────────────────────────────────────────────────────┤
  │  runSession(genomes/<childHash>, suite=train, parentHash). Control is 100%   │
  │  REUSED via (model, task_hash) → the generation costs SKILL CELLS ONLY.      │
  ├─ 4. PROMOTION GATE = the GENERALIZATION GAP ───────────────────────────────┤
  │  a child that beats the incumbent on TRAIN with significance is run ONCE vs  │
  │  the TEST suite; promote iff Δ_test > 0 and non-inferior to Δ_train.         │
  │  Selection (step 1) NEVER reads a test row.                                  │
  └─────────────────────────────────────────────────────────────────────────────┘

  files (DATA_DIR):  genomes/<hash>/SKILL.md+refs      DB:  variants · queue · sessions ·
                     sessions/<id>/ (per v3)                 cell_metrics · test_results · session_tasks
```

New modules: `scripts/fitness.js`, `scripts/mutate.js`, `scripts/mutate-loop.js`, `scripts/genome.js`
(+ `scripts/run-session.js` factored out of `run.js`). New tables: `variants`, `queue`. New dir:
`data/genomes/`.

---

## 4. Dependency A — two disjoint suites (the prerequisite) <a id="4-suites"></a>

The loop is mechanical without it, but the **proof** needs a held-out test suite the author did not
write. Two routes:

1. **Public benchmark (design-v3 §8, step 6).** SWE-bench's two upstream datasets → two suites
   (`swebench-…-train`, `swebench-…-test`) with `split` set; partial-credit scores give the gradient
   non-inferiority needs. This is the recommended source and the reason step 6 precedes the mutator in
   v3 §12.
2. **Author-provided split.** Any two `eval/` suites with disjoint `tasks.jsonl` and `split: train` /
   `split: test` in their `suite.md`. Cheaper to stand up for a first end-to-end; weaker as a
   contamination control.

Config registers both under `suites` (v3 §11); the loop takes a train suite name + a test suite name.
A subsampled slice **must `log()`** what it dropped (v3 §13) — silent truncation reads as full coverage.

**Requirement:** at least one `(train, test)` suite pair with disjoint task ids. Continuous scoring
strongly preferred (binary pass/fail gives selection a staircase — v3 §9).

---

## 5. Dependency B — genome store + `variants`/`queue` schema <a id="5-schema"></a>

### 5.1 Content-addressed genome store — `scripts/genome.js`

A variant's skill folder lives at `data/genomes/<hash>/`, where `hash = hashTree(folder)` — the SAME
content hash `session.js` already computes for `skill_hash`. So **`variants.hash == sessions.skill_hash`**
for any session that evaluated that genome. Store under `DATA_DIR` so `SKILL_EVAL_DATA_DIR` redirects it.

```js
// scripts/genome.js
import { DATA_DIR } from "./config.js";
import { hashTree } from "./session.js";
export const GENOMES_DIR = path.join(DATA_DIR, "genomes");
export function genomeDir(hash) { return path.join(GENOMES_DIR, hash); }
export function hasGenome(hash) { return fs.existsSync(path.join(genomeDir(hash), "SKILL.md")); }
// Write a freshly-produced skill folder, content-address it, dedup. Returns the hash.
export function commitGenome(srcDir) {
  const hash = hashTree(srcDir);                 // same scheme as skill_hash (excludes eval/, .git, …)
  const dest = genomeDir(hash);
  if (!fs.existsSync(dest)) fs.cpSync(srcDir, dest, { recursive: true });  // immutable; dedup by hash
  return hash;
}
```

A genome is a skill folder **without `eval/`** — the suite (the test universe) is orthogonal to the
skill (v3 §3). `hashTree` already excludes `eval/`, so two genomes that differ only in their (absent)
eval compare equal — correct.

### 5.2 New tables (additive — no rebuild) — `scripts/db.js` DDL

```sql
CREATE TABLE IF NOT EXISTS variants (
  hash         TEXT PRIMARY KEY,          -- content hash of the genome (== skill_hash)
  parent_hash  TEXT,                      -- the hash it was mutated FROM; NULL for a hand-authored root
  generation   INTEGER NOT NULL DEFAULT 0,-- lineage depth (root = 0)
  mutation_op  TEXT,                      -- the operator that produced it; NULL for roots
  seed         TEXT,                      -- the (parent_hash, op, seed) reproducibility key
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_variants_parent ON variants(parent_hash);

CREATE TABLE IF NOT EXISTS queue (
  variant_hash TEXT NOT NULL REFERENCES variants(hash),
  suite_id     TEXT NOT NULL,             -- which suite to evaluate it against
  split        TEXT,                      -- denormalized for convenience (train/test)
  status       TEXT NOT NULL DEFAULT 'pending', -- pending → claimed → done → failed
  claimed_by   TEXT,                      -- worker id (pid/host) for atomic claims
  claimed_at   TEXT,
  session_id   TEXT,                      -- the session that fulfilled it (once run)
  PRIMARY KEY (variant_hash, suite_id)
);
```

Writers on the `Db` class: `insertVariant({hash,parent_hash,generation,mutation_op,seed,created_at})`
(INSERT OR IGNORE — genomes are immutable), `getVariant(hash)`, `enqueue(variant_hash, suite_id, split)`,
`claimNext(workerId)` (atomic `UPDATE … SET status='claimed' WHERE status='pending' … LIMIT 1` via a
transaction + `RETURNING`), `completeQueue(variant_hash, suite_id, session_id, status)`,
`lineage(hash)` (recursive CTE over `parent_hash`).

### 5.3 Logical FK `sessions.skill_hash → variants.hash` + backfill

Files are truth (v3 §14), so keep the FK **logical** (don't add an enforced constraint that a partial
reindex could trip). Backfill one `variants` row per existing distinct `skill_hash`:

```sql
INSERT OR IGNORE INTO variants (hash, parent_hash, generation, mutation_op, seed, created_at)
SELECT s.skill_hash,
       (SELECT s2.parent_hash FROM sessions s2 WHERE s2.skill_hash = s.skill_hash AND s2.parent_hash IS NOT NULL LIMIT 1),
       0, NULL, NULL, MIN(s.started_at)
FROM sessions s GROUP BY s.skill_hash;
-- then a second pass sets generation from a recursive CTE over parent_hash (roots = 0).
```

`parent_hash` is **already on disk** in `sessions` (v3 laid it from day one), so backfill is a
projection, not a reconstruction. **No existing row changes** (v3 §9). Run it in the `openDb` migration
guarded by `SELECT 1 FROM sqlite_master WHERE name='variants'`-style idempotence, like the v2 metric
rebuild.

---

## 6. Dependency C — evaluate-by-hash (`runSession` refactor) <a id="6-runsession"></a>

The loop must evaluate a genome **by hash**, against a **chosen suite**, recording **`parentHash`** —
all of which `prepareSession` already supports (`opts.suiteDir`, `opts.parentHash`). The only gap is
that `run.js` is a CLI bound to `--skill-dir`. Factor its body out:

```js
// scripts/run-session.js  (run.js becomes a ~15-line CLI that parses argv and calls this)
export async function runSession(db, baseCfg, {
  skillDir,            // a genome dir (genomeDir(hash)) or a live skill
  suiteName, suiteDir, // which suite (train/test); resolves like run.js --suite
  parentHash = null,   // recorded on the session (lineage)
  models, replicates, fullMatrix = false,
  serve = false, keep = false,
}) {
  const cfg = withOverrides(baseCfg, { models, replicates });
  const session = prepareSession(db, cfg, skillDir, { suiteDir, parentHash, fullMatrix, baselineMaxAgeIso: baselineMaxAgeIso(cfg) });
  await runBuilds(db, session, cfg);
  await runTests(db, session, cfg, /* builds */ undefined ?? (await runBuilds…));  // (same order as run.js)
  db.finalizeSession(session.id, "complete", new Date().toISOString());
  await reindexSession(db, session.sessionDir, session.id);
  if (!keep) retainSession(db, session);
  return session;                          // caller reads session.id / skillHash / split
}
```

Add `--parent-hash <hash>` to `run.js` for manual lineage. The loop calls `runSession` **in-process**
(no child process), reusing the open `db`. Per-task control reuse means a child's `train` session runs
**skill cells only** automatically — the affordability seam doing the heavy lifting (v3 §6), nothing
loop-specific required.

---

## 7. Dependency D — fitness: delta, CI, non-inferiority, selection <a id="7-fitness"></a>

The load-bearing missing piece — a new `scripts/fitness.js`. Everything here is **query-time** over
existing rows; nothing is stored (v3 §13). Zero deps: a pure-JS bootstrap gives distribution-free CIs
that behave at the small `n` a few replicates produce.

### 7.1 The sample for a `skill_hash` on a suite

Pool the **skill** cells over `(task × replicate)` across **all** complete sessions of that `skill_hash`
on that suite (repeat-eval accretion — v3 §9). Per-cell score = `score_sum/total`; per-cell cost =
`cellCost(row, cfg)`. Filter by `split` — **this filter is the wall**:

```js
function skillCells(db, cfg, { skillHash, suiteId, split, condition = "skill" }) {
  // SELECT cm.* FROM cell_metrics cm JOIN sessions s ON s.id=cm.session_id
  //  WHERE s.skill_hash=? AND s.suite_id=? AND s.split IS ? AND cm.condition=? AND cm.status='complete'
  // → [{score: score_sum/total, cost: cellCost(row,cfg)}]
}
```

### 7.2 Bootstrap CI + non-inferiority

```js
// Lower bound of mean(A) − mean(B) at confidence 1−alpha, by resampling cells with replacement.
// Vary the resample by index, not Math.random() (unavailable in workflows; in plain scripts a seeded
// PRNG keeps runs reproducible). B≈2000.
function bootstrapDiffCI(A, B, { alpha = 0.05, iters = 2000, seed = "fit" }) { … return { lo, hi, point }; }

// Variant is NON-INFERIOR to incumbent if it is at most `margin` worse with confidence 1−alpha:
//   lowerBound( mean(variant) − mean(incumbent) ) ≥ −margin
function nonInferior(variant, incumbent, { margin, alpha }) {
  const ci = bootstrapDiffCI(variant, incumbent, { alpha });
  return { ok: ci.lo >= -margin, ci };           // STRICTLY better when ci.lo > 0
}
```

`margin` (the non-inferiority δ) is the largest score drop tolerated to win on cost — a config knob
(`mutate.nonInferiorityMargin`, e.g. `0.01` absolute, or a fraction of incumbent score). Document the
choice; it is the single most consequential selection parameter.

### 7.3 The within-session delta (the reported claim & the gate metric)

```js
// Δ = skill − control on a suite. Control is reused per (model, task_hash) (v3 §6), so for a given
// suite skill and control share the apparatus — the delta cancels contamination + scaffold (v3 §2).
function suiteDelta(db, cfg, { skillHash, suiteId, split }) {
  const skill   = skillCells(db, cfg, { skillHash, suiteId, split, condition: "skill"   }).map(c=>c.score);
  const control = skillCells(db, cfg, { skillHash, suiteId, split, condition: "control" }).map(c=>c.score);
  // control rows come from the reused baselines (regimeBaseline) when not re-measured.
  return bootstrapDiffCI(skill, control, { … });   // { point: Δ, lo, hi }
}
```

### 7.4 Selection objective (TRAIN only)

```js
// Among candidate variants whose TRAIN score is non-inferior to the incumbent, return the lowest-COST
// one (tie-break: higher mean score). Reads ONLY split='train'. NEVER touches test rows.
export function selectChampion(db, cfg, { suiteId, incumbentHash, candidateHashes, margin, alpha }) {
  const inc = skillCells(db, cfg, { skillHash: incumbentHash, suiteId, split: "train" }).map(c=>c.score);
  const ranked = candidateHashes.map((h) => {
    const cells = skillCells(db, cfg, { skillHash: h, suiteId, split: "train" });
    const ni = nonInferior(cells.map(c=>c.score), inc, { margin, alpha });
    const cost = mean(cells.map(c=>c.cost));
    return { hash: h, nonInferior: ni.ok, scoreCI: ni.ci, cost, score: mean(cells.map(c=>c.score)) };
  });
  const eligible = ranked.filter(r => r.nonInferior);
  eligible.sort((a,b) => a.cost - b.cost || b.score - a.score);
  return { champion: eligible[0] ?? null, ranked };       // null → no variant beat the bar this gen
}
```

This is the SELECT step of the loop. Variance comes from the cells **and** accreted repeat sessions —
the more an incumbent is re-evaluated, the tighter the bar (v3 §9).

---

## 8. Dependency E — the mutate step <a id="8-mutate"></a>

`scripts/mutate.js` — the one genuinely *creative* component. It reads a parent genome, applies a
**mutation operator** via an LLM, writes a content-addressed child, and records the lineage.

### 8.1 Operators (a registry, each a prompt template)

```
tighten     compress instructions without dropping a capability  (the primary cost-reducer)
prune-ref   drop a reference file the skill rarely needs
inline-ref  fold a small reference back into SKILL.md (fewer per-turn reads)
rephrase    restate guidance more directly (no semantic change)
reorder     move the load-bearing instruction earlier
split/merge sections
```

The cost objective (v3) makes `tighten`/`prune-ref`/`inline-ref` the workhorses — they cut the skill's
embedded-body cache-write + per-turn reference reads (v2 §13), which is exactly what COST measures.

### 8.2 The call

```js
export async function mutate(db, { parentHash, op, seed }) {
  const parent = genomeDir(parentHash);
  // Deterministic-addressable: a child is identified by what produced it.
  // Prompt = the operator template + parent SKILL.md + reference files (read from the genome).
  const tmp = mkdtemp();                          // build the child in a temp dir
  await runMutatorLLM({ op, seed, parentDir: parent, outDir: tmp });  // edits SKILL.md/refs into tmp
  const childHash = commitGenome(tmp);            // content-address + dedup (genome.js)
  const generation = (db.getVariant(parentHash)?.generation ?? 0) + 1;
  db.insertVariant({ hash: childHash, parent_hash: parentHash, generation, mutation_op: op, seed, created_at: nowIso });
  return childHash;                               // == a future session's skill_hash
}
```

- **Reproducibility & dedup:** the genome is identified by *content* (`childHash`); the *recipe* is
  `(parent_hash, op, seed)` on the `variants` row. If a mutation reproduces a known genome, `commitGenome`
  dedups and `insertVariant` is `OR IGNORE` — no wasted eval (the loop checks `hasGenome`/prior sessions
  before enqueuing).
- **Mutator binary seam:** drive the LLM through `claude -p` for zero new deps, behind a
  `SKILL_EVAL_MUTATOR_BIN` env override (mirroring `SKILL_EVAL_CLAUDE_BIN`) so the loop is testable with
  a deterministic **fake mutator** (e.g. one that mechanically strips a line) at zero cost.
- The mutator writes **only the skill** (no `eval/`) — the suite is fixed by the loop, not the variant.

---

## 9. Dependency F — the loop driver, queue & promotion gate <a id="9-loop"></a>

`scripts/mutate-loop.js` — deterministic control flow over the modules above.

```js
for (let gen = 0; gen < generations; gen++) {
  // 1. SELECT incumbents over TRAIN (fitness.js). gen 0: the hand-authored root(s).
  const incumbent = currentChampion;                       // by selectChampion across known variants
  // 2. MUTATE: k children via varied operators (mutate.js); skip genomes already evaluated.
  const children = [];
  for (let i = 0; i < k; i++) children.push(await mutate(db, { parentHash: incumbent, op: pickOp(i), seed: `${gen}:${i}` }));
  // 3. EVALUATE each child vs the TRAIN suite (runSession; control 100% reused → skill cells only).
  for (const h of children) { db.enqueue(h, trainSuiteId, "train"); }
  await drainQueue(db, baseCfg, { trainSuiteName });        // claimNext → runSession → completeQueue
  // 4. SELECT champion of the generation over TRAIN.
  const { champion } = selectChampion(db, cfg, { suiteId: trainSuiteId, incumbentHash: incumbent, candidateHashes: children, margin, alpha });
  if (!champion) { log(`gen ${gen}: no non-inferior cheaper child`); continue; }
  // 5. PROMOTION GATE = the generalization gap. The ONLY place a test row is read.
  await runSession(db, baseCfg, { skillDir: genomeDir(champion.hash), suiteName: testSuiteName, parentHash: incumbent });
  const dTrain = suiteDelta(db, cfg, { skillHash: champion.hash, suiteId: trainSuiteId, split: "train" });
  const dTest  = suiteDelta(db, cfg, { skillHash: champion.hash, suiteId: testSuiteId,  split: "test"  });
  const holds = dTest.lo > 0 && (dTest.point >= dTrain.point - gapMargin);   // Δ_test > 0 AND non-inferior to Δ_train
  if (holds) { currentChampion = champion.hash; log(`gen ${gen}: PROMOTE ${champion.hash.slice(0,8)} (cost↓, Δ_test=${dTest.point.toFixed(3)})`); }
  else        log(`gen ${gen}: REJECT — overfit (Δ_train=${dTrain.point.toFixed(3)} ≫ Δ_test=${dTest.point.toFixed(3)})`);
}
```

- **The wall is a query filter, not storage (v3 §13).** Test-suite sessions are stored identically to
  train ones; *selection* (`selectChampion`, step 4) filters `split='train'`; only the **gate** (step 5)
  reads test rows. Recording test results the mutator can't select on is the whole point — `Δ_train ≫
  Δ_test ≈ 0` is overfitting made visible.
- **The `queue` table** makes the eval phase crash-resumable and parallelizable: workers `claimNext`
  atomically, `runSession`, `completeQueue`. A single-process loop can skip it, but it's cheap insurance
  and the seam for distributed workers later.
- **Affordability:** step 3 reuses the parent's control across the whole train suite (v3 §6), so a
  generation of K children costs **K × (skill cells only)**, not K × full matrix.

---

## 10. Dashboard & reporting deltas <a id="10-dashboard"></a>

All additive to the v3 dashboard (design-v3 §10):

- **Lineage view** — a tree over `variants.parent_hash` (recursive CTE), each node badged with its
  train COST and `Δ_train`/`Δ_test`; the promoted path highlighted. `/api/lineage`.
- **Generalization-gap panel** — `Δ_train` vs `Δ_test` per promoted variant, with the wall annotated;
  the headline answer to "did the skill capture something real."
- **Cost-vs-capability frontier** — scatter of (COST, score) per variant on train, the non-inferiority
  margin drawn as a band; the champion is the leftmost non-inferior point.
- **Generations-over-time** — champion COST per generation (the optimization curve).

`/api/metric` already separates series by `split` (v3 §10), so train/test stay distinct with no change.

---

## 11. Configuration deltas <a id="11-config"></a>

```jsonc
{
  "mutate": {
    "trainSuite": "swebench-lite-train",   // suites[] name, split=train
    "testSuite":  "swebench-lite-test",    // suites[] name, split=test
    "generations": 10,
    "childrenPerGen": 6,
    "operators": ["tighten","prune-ref","inline-ref","rephrase"],
    "nonInferiorityMargin": 0.01,          // δ: max tolerated score drop to win on cost
    "gapMargin": 0.01,                     // δ for Δ_test non-inferior to Δ_train
    "alpha": 0.05,                         // CI confidence = 1 − alpha
    "bootstrapIters": 2000,
    "models": ["claude-opus-4-8"],         // selection matrix (subset of matrix.models)
    "replicates": 5
  }
}
```

`mutate-loop.js` gains a CLI: `node scripts/mutate-loop.js --root <skill-dir|hash> [--generations N]
[--dry-run]`. `--dry-run` uses `SKILL_EVAL_MUTATOR_BIN`/`SKILL_EVAL_CLAUDE_BIN` fakes (no spend).

---

## 12. Implementation sequencing <a id="12-sequencing"></a>

Each step is additive and independently testable; nothing reshapes a shipped table or contract.

```
  1  Schema      variants + queue tables; insertVariant/getVariant/enqueue/claimNext/lineage;
                 logical FK + backfill (one variants row per skill_hash). Idempotent migration.
  2  Genome      scripts/genome.js: GENOMES_DIR under DATA_DIR, commitGenome (content-address+dedup).
  3  runSession  factor run.js → run-session.js; --parent-hash; evaluate-by-hash (genomeDir).
  4  Fitness     scripts/fitness.js: skillCells, bootstrapDiffCI, nonInferior, suiteDelta,
                 selectChampion (split='train' filter = the wall).
  5  Mutate      scripts/mutate.js: operator registry + runMutatorLLM (SKILL_EVAL_MUTATOR_BIN) +
                 commit + insertVariant.
  6  Loop        scripts/mutate-loop.js: select→mutate→enqueue→drain→gate; queue claims; promotion.
  7  Suites      (prereq for a REAL run) the SWE-bench adapter (design-v3 §8) or an author train/test pair.
  8  Dashboard   lineage tree, gap panel, cost-vs-capability frontier, generations chart.
```

Dependency order: 1 → 2 → 3 → 4 → 5 → 6, with 7 needed before a meaningful (non-dry) run and 8 in
parallel after 6. Steps 1–6 stand alone and are fully verifiable with fakes + a synthetic train/test
pair (§17).

---

## 13. The execution harness <a id="13-harness"></a>

The §9 loop driver is the *control flow*; this section is the *runtime* it executes in — how work is
scheduled, bounded, and resumed across a long mutation run.

**Two concurrency tiers — don't conflate them.**
- *Within a session:* `runBuilds` already caps at `config.concurrency` cells in flight (`builds.js`).
  Unchanged.
- *Across sessions:* the loop evaluates many variants. Either run sessions **serially** (the simplest
  driver — one `runSession` at a time, each internally parallel) or run **W queue workers**, each
  draining the `queue` table. Serial is the default; workers are the scale path.

Effective parallelism = (sessions in flight) × (cells per session); pick W so `W × config.concurrency`
stays within what the host's sandbox tier (§15) and memory allow, and `log()` the chosen fan-out.

**The `queue` table is the resume + distribution seam.**
- `enqueue(variant_hash, suite_id, split)` at generation start; `claimNext(workerId)` is an atomic
  single-statement `UPDATE … SET status='claimed', claimed_by=?, claimed_at=? WHERE status='pending' …
  LIMIT 1 RETURNING *` inside a transaction (SQLite serializes writers → no double-claim);
  `completeQueue` records `session_id` + `done`/`failed`.
- **Crash resume:** a dead worker leaves a `claimed` row with a stale `claimed_at`. On startup the
  harness reclaims rows past a lease (`status='claimed' AND claimed_at < now−lease → 'pending'`), then
  the existing `reconcileAbandoned` (`reindex.js`) salvages the half-finished session from files
  (files-are-truth). Nothing is lost or double-counted.
- **Idempotent dedup:** before enqueuing a child, skip it if a complete session already evaluated
  `(skill_hash, suite_id)` (or `hasGenome` + a `done` queue row exists). Re-running the loop resumes
  rather than repeats.

**Budget governance.** A mutation run is open-ended — cap it. Track output-token spend (and/or dollars
via `cellCost`) across sessions; once a per-generation or per-run ceiling is hit, stop enqueuing,
finish in-flight work, and report what was skipped. A hard ceiling, `log()`-ged when it truncates,
never silent.

**Phase shape per generation:** select (read-only) → mutate K (cheap LLM, parallel) → enqueue → drain
(the expensive phase, W workers) → gate winners (one extra session each, on test). A barrier between
mutate and drain is fine (mutate is cheap); within drain, items are independent so workers pull greedily.

**CLI:** `node scripts/mutate-loop.js --root <hash|dir> [--workers W] [--generations N] [--budget-usd X]
[--dry-run]`. Everything writes under `DATA_DIR`, so `SKILL_EVAL_DATA_DIR` isolates an entire run (and
`--dry-run` wires the fakes — §17).

---

## 14. Agent orchestration <a id="14-orchestration"></a>

Three LLM roles, driven separately:

| Role | What it does | Cadence | Where |
|---|---|---|---|
| **Build agent** | solves a task in a cell (`claude -p`) | M×T×N per session | already orchestrated (`supervisor.js`) — unchanged |
| **Mutator agent** | edits a parent genome → child | K per generation | new (`mutate.js`) |
| **Critic agent** (optional) | pre-screens a child before the costly eval | ≤K per generation | new |

**Driving the agents — CLI by default, SDK only for structure.** The repo already drives build agents
through the `claude -p` CLI behind the `SKILL_EVAL_CLAUDE_BIN` seam (zero deps). Drive the **mutator**
the same way — `claude -p <prompt> --model <id> …` behind a parallel `SKILL_EVAL_MUTATOR_BIN` seam — so
the loop stays dependency-free and the fake-mutator test path is trivial. Reach for the Anthropic SDK
(`@anthropic-ai/sdk`) only when you want **structured outputs** (force the edit into a strict JSON
shape) or **prompt caching** (below) — a deliberate dependency, not the default.

**Models + effort per role** (defaults from `config.json`; each is a deliberate per-role choice, not a
cost-downgrade of one model):
- **Mutator → `claude-opus-4-8`, `effort: "high"`** (or `xhigh`), adaptive thinking
  (`thinking: {type: "adaptive"}`). The creative edit is the quality-sensitive step — use the most
  capable model.
- **Critic → a cheaper tier (`claude-haiku-4-5` / `claude-sonnet-4-6`), `effort: "low"`.** A pre-screen
  is a cheap gate; spending Opus on it is waste.

**Diversity WITHOUT temperature (important).** On `claude-opus-4-8` / `4.7` / `fable-5` the sampling
knobs (`temperature`, `top_p`, `top_k`) are **removed and 400 if sent** — you cannot turn up temperature
to diversify a generation. Get spread instead from: (a) a **different `mutation_op` per child**, (b)
passing the **already-tried sibling genomes** into each child's prompt with "produce a variant
materially different from these," and (c) varying a **`seed` token in the prompt** (recorded on the
`variants` row for reproducibility). This is *why* `seed` is a prompt input, not an API parameter.

**Prompt-cache the parent across a generation.** Mutating one parent into K children, the parent
SKILL.md + reference files + operator preamble are an identical prefix across all K calls. Put them
first with a `cache_control` breakpoint and vary only the per-child operator instruction + seed after
it — the parent (usually the bulk of the tokens) is written once and read K−1 times (~0.1× each).
Requires the SDK path; verify with `usage.cache_read_input_tokens`, and keep the prefix byte-identical
(no timestamps/UUIDs before the breakpoint) or it silently won't cache.

**The mutator as a bounded agent.** Single-shot is fine to start (read parent → emit edited files). For
higher-quality edits, allow a short loop — propose → self-check ("did I preserve the capability while
cutting cost?") → revise — capped at a few turns (the same `--max-turns` lever builds use). Its tools
are read-parent / write-child; it writes **only the skill**, never `eval/`.

**The critic (optional, valuable at scale).** Each eval is expensive (M×T×N builds); a broken or
capability-stripped child wastes all of it. A cheap critic reads (parent, child diff) and predicts
"still a valid skill that plausibly preserves the capability?" — killing the obvious failures before
they reach the queue. Cheap model, low effort, tuned for **high recall** (only drop the clearly broken);
`log()` how many it dropped (a silent over-aggressive critic starves the search).

**Concurrency:** mutator calls are cheap and independent → fire all K in parallel (a barrier), then
enqueue survivors; eval is the expensive phase the workers drain. Never block a generation's eval on a
slow mutator call.

---

## 15. Sandboxing on Windows <a id="15-sandbox"></a>

**The risk.** Every build runs `claude -p --dangerously-skip-permissions` (`supervisor.js`) in the
cell's cwd — the agent can run arbitrary commands, and the inputs are semi-trusted at best: LLM-authored
skill output, benchmark repos (SWE-bench clones), and author-written graders all execute. Today the only
isolation is a separate cwd per cell + a process-tree kill on exit (`terminateProcessTree`). For a
hands-off loop running thousands of builds over provisioned repos, that is not enough.

**The boundary the loop needs (independent of mechanism):**
- The **build** runs with the skill + inputs but **never the answer key** (already true — `eval/` is
  never copied into a cell, v3 §14).
- The **grader** runs with the answer key but the agent is gone (it grades the settled deliverable). For
  SWE-bench this is the instance's own Docker image running `test_patch` — a *separate* sandbox from the
  build.
- A failed/timed-out sandbox fails **one cell**, never the orchestrator (the supervisor + provision hook
  already write `.failed` and move on).

**Tiers (Windows-specific), weakest → strongest:**

| Tier | Mechanism | Isolation | Concurrency | Use |
|---|---|---|---|---|
| **0 (today)** | separate cwd + process-tree kill | none (shared FS / user / net) | unlimited | trusted skills, dev |
| **1** | **Job Object** (kill-on-close + CPU/mem/process caps) + **restricted / low-integrity token** or **AppContainer** + per-cell **low-priv user & ACLs** + **firewall egress rule** | medium (native, same kernel) | high (cheap) | semi-trusted local builds — the realistic default |
| **2** | **WSL2 + Docker** (one Linux container per cell) | strong (kernel namespaces) | high (containers are light) | untrusted code **and the SWE-bench path** — design-v3 §8's grader already runs in the instance's Docker image |
| **3** | **Windows Sandbox** (`.wsb` ephemeral VM) or **Hyper-V VM** per batch | strongest (separate VM) | **constrained** — Windows Sandbox historically allows ~one instance at a time; VMs are heavy/slow | spot-checks, a periodic high-assurance re-run — not the hot loop |

**Recommended:** move to **Tier 2 (WSL2 + Docker)** the moment real benchmarks enter — genuine kernel
isolation, scales by running N containers, and is exactly what SWE-bench grading needs anyway (so step 6
and sandboxing converge on the same mechanism). Use **Tier 1** for local greenfield suites where
spinning Docker per cell is overkill. Keep **Tier 0** only for trusted, author-written skills in
development.

**Offload option — Managed Agents.** Instead of sandboxing locally, the build/grade step can run on
**Anthropic-hosted per-session containers** (Managed Agents): each session gets an isolated workspace
where bash/file/code tools execute, with `limited` networking (deny-by-default egress + `allowed_hosts`).
That removes Windows sandboxing from your plate; the trade is a different execution model (the agent loop
runs server-side) and a beta surface. A **self-hosted** Managed Agents environment keeps the compute on
your infra (you own container hardening) while still using hosted orchestration. Worth considering if
local Windows isolation proves fiddly at scale.

**How it wires into the harness.** The sandbox is the unit `runSession`'s build + grade run *inside*.
Cleanest seam: make the **command launcher** swappable behind the existing env seam —
`SKILL_EVAL_CLAUDE_BIN` already lets the build point at a wrapper. A Tier-1/2 wrapper is a thin script
that takes the same args and runs `claude` inside a Job Object / `docker run` / `wsl` invocation with the
cell cwd bind-mounted; the provision hook (v3 §4) and grader spawn the same way. No change to loop logic
— only what "run this command" means.

**Windows gotchas that bite a long unattended run** (any tier):
- **File locks block cleanup.** A child still holding a handle makes retention's `rmSync(cwd)` fail on
  Windows (unlike POSIX). The supervisor's process-tree kill is load-bearing; retention should
  retry-with-backoff on `EBUSY`/`EPERM`, and the provisioned-cwd always-delete (v3 §7) must tolerate a
  locked file.
- **Path length.** Deep provisioned repos under deep session dirs can exceed the legacy 260-char
  `MAX_PATH`. Enable long-path support or keep `DATA_DIR` short (a sandbox with its own FS sidesteps it).
- **Antivirus / Defender** scans every file a build writes — it can dominate wall-clock across thousands
  of cells. Exclude `DATA_DIR`, or run builds inside a container the host AV doesn't scan.
- **`--dangerously-skip-permissions` is exactly that** — it disables the CLI's own guardrails, so the
  sandbox *is* the guardrail. Never run an untrusted suite at Tier 0.
- **Concurrency reality check.** Tier 3's ~single-Windows-Sandbox-instance limit is incompatible with
  `config.concurrency > 1`; if you need Tier-3 assurance, run those cells serially and reserve them for
  spot-checks.

---

## 16. Invariants & rules <a id="16-invariants"></a>

```
  ┌─ Fitness = minimize COST s.t. mean score statistically NON-INFERIOR — never point-equality on one
  │  run, never a flat token sum. δ (the margin) and α are explicit config, not hidden constants.
  ├─ THE TRAIN/TEST WALL IS A QUERY FILTER. selection reads split='train' and NEVER a test row; the
  │  promotion gate is the only reader of test rows. Test results exist only to measure the gap.
  ├─ The reported claim is the within-session skill−control DELTA with a CI — never an absolute resolve
  │  rate (contamination + scaffold inflate both arms; the delta cancels them).
  ├─ Promote iff Δ_test > 0 AND Δ_test non-inferior to Δ_train. Δ_train ≫ Δ_test ≈ 0 ⇒ overfit ⇒ reject.
  ├─ Genomes are CONTENT-ADDRESSED and IMMUTABLE (genomes/<hash>/). variants/sessions are append-only;
  │  nothing is overwritten. A mutation that reproduces a known genome dedups (no re-eval).
  ├─ variants.hash == sessions.skill_hash; lineage is child.parent_hash = parent.skill_hash. parent_hash
  │  was recorded from v3 day one, so backfill is a projection — no existing row changes.
  ├─ A generation costs SKILL CELLS ONLY: control is reused per (model, task_hash). Adding a task to a
  │  suite never invalidates existing baselines (v3 §6).
  ├─ Variance for the non-inferiority test comes from (task × replicate) cells PLUS accreted repeat
  │  sessions of the same skill_hash. More repeats → tighter bar.
  └─ Files are truth; variants/queue are a rebuildable projection (variants from sessions+genomes; queue
     is transient). A subsampled suite slice must log() what it dropped.
```

---

## 17. Verification plan (fakes, zero spend) <a id="17-verify"></a>

Extends the existing temp-dir + fake-claude harness (`SKILL_EVAL_DATA_DIR`, `SKILL_EVAL_CLAUDE_BIN`).

1. **Synthetic train/test suite pair** with disjoint task ids; a **fake mutator** (`SKILL_EVAL_MUTATOR_BIN`)
   that deterministically edits SKILL.md (e.g. drops a line per `seed`), and a **fake claude** whose
   score is a known function of the skill content (so a "better"/"cheaper" genome is predictable).
2. **Schema/backfill:** open a copy of the real DB → `variants` backfilled (one row per distinct
   `skill_hash`, `parent_hash` projected, generation from the CTE); idempotent on re-open.
3. **Genome store:** `commitGenome` content-addresses + dedups (same content → same hash → no copy).
4. **runSession by hash:** a session for `genomeDir(hash)` records `skill_hash == hash` and the passed
   `parent_hash`; on train it runs **skill cells only** when a baseline exists (per-task reuse).
5. **Fitness:** on crafted samples, `nonInferior` accepts a within-margin variant and rejects a clearly
   worse one; `selectChampion` returns the lowest-COST non-inferior candidate; the query **never selects
   a test row** (assert by seeding a test session whose inclusion would change the pick).
6. **Loop:** a 2-generation `--dry-run` promotes a genome that is cheaper + non-inferior on train AND
   holds on test, and **rejects** an injected "train-only" overfit genome (high Δ_train, ~0 Δ_test).
7. **Queue:** `claimNext` is atomic (no double-claim under two workers); a killed worker's claim is
   reclaimable; `completeQueue` records the session id.

The only true-cost check is a real `claude` mutate + a real benchmark suite — out of scope here; call it
out explicitly.

---

## 18. Rejected alternatives <a id="18-rejected"></a>

- **Optimize the absolute resolve rate.** Goodharts to contamination/scaffold (v3 §2). → optimize the
  delta; gate on the generalization gap.
- **Binary pass/fail selection.** A staircase where most mutations move the mean by exactly zero (v3 §9).
  → continuous partial-credit scores so non-inferiority gets gradient and converges with fewer replicates.
- **Enforce the wall in storage** (separate test DB / no test rows during selection). → store everything
  identically; filter `split='train'` at the query layer — recording the gap is the diagnostic's value.
- **Mutate in place** (edit the skill dir). → content-addressed immutable `genomes/<hash>/`: dedup,
  reproducible lineage, and `variants.hash == skill_hash` for free.
- **A `fitness` column on sessions/variants.** A stored roll-up goes stale on a pricing/margin change. →
  query-time in `fitness.js`, same rule as COST/EFFORT (v3 §13).
- **One eval per variant.** Too noisy to select on. → repeat-eval accretion over immutable sessions
  tightens the variance estimate; the non-inferiority test consumes it.
- **A standalone task = its own session per variant.** Explodes the session count and breaks per-task
  reuse. → the v3 4-axis cell (`model × condition × task × replicate`) already holds a whole suite in one
  session.
```
