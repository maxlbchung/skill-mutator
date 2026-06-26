// The optimization loop: greedy hill-climb with a memory of failures, driving the mutator's OWN
// stateless evaluator (scripts/eval/evaluate.js) — no skill-eval at runtime (design v2).
//
//   round 0 : evaluate the seed; its cost/steps become the normalization reference.
//   round r : a single agent (seeing the full change history) makes ONE change -> a candidate genome.
//             Reject if it breaks a reference (cheap, no eval). Otherwise evaluate it on the suite and
//             score it (composite = eval - wCost*cost - wSteps*steps). KEEP iff the composite improved
//             by more than minImprovement; else REJECT. A rejected change is discarded and logged with
//             its (negative) per-metric delta; the next round mutates the LAST KEPT incumbent again.
//
// Everything persists to ONE mutator.db (db.js): runs · attempts (the change history) · evaluations ·
// cells · tests · genomes. The loop opens an evaluation row + seeds pending cells BEFORE calling
// evaluate(), drives cells live via onCell, then finishEvaluation + scores from the DB. A crash leaves
// a 'running' evaluation whose unfinished cells are re-run on resume (cheaper than reconcileAbandoned).
//
//   node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>]
//        [--rounds N] [--model <id>] [--mutator-model <id>] [--replicates N] [--sandbox none|omnigent] [--keep]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, assertModelPriced, DATA_DIR, DB_PATH, EVALS_DIR, WORK_DIR, BRIEFING_FILE } from "./config.js";
import { openDb } from "./db.js";
import { makeLauncher } from "./sandbox/index.js";
import { loadSuite } from "./eval/suite.js";
import { evaluate } from "./eval/evaluate.js";
import { commitGenome, genomeDir } from "./genome.js";
import { mutate } from "./mutate.js";
import { checkReferences } from "./critic.js";
import { scoreEvaluation } from "./score.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const hasArg = (n) => process.argv.includes(n);
const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));
const sd = (x) => (x == null ? "n/a" : (Number(x) >= 0 ? "+" : "") + Number(x).toFixed(4));

function resolveSuite(cfg, name) {
  const entry = cfg.suites?.[name];
  const dir = typeof entry === "string" ? entry : entry?.dir;
  if (!dir) {
    console.error(`unknown suite "${name}" (config.suites: ${Object.keys(cfg.suites ?? {}).join(", ") || "none"})`);
    process.exit(1);
  }
  const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
  return { dir: abs, ...loadSuite(abs) };
}

// Deterministic run id from the run's identity, so re-invoking the same experiment (same data-dir)
// RESUMES that run, while a different config / seed starts a fresh run row (multi-run DB, design §5 d4).
function deriveRunId({ suite, holdout, model, replicates, weights, seedHash }) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ suite, holdout, model, replicates, weights, seedHash }))
    .digest("hex")
    .slice(0, 16);
}

// The mutator agent's briefing — the run-scoped projection of the change history (design §5: the agent
// is handed THIS rendered file, never the DB). Reads db.attemptsFor(runId), so it sees only its own run.
function renderForAgent(attempts, incumbent) {
  const L = [];
  L.push("# Objective");
  L.push(
    "Improve this skill to MAXIMIZE a composite score. Priority order: (1) eval score — most important; " +
      "(2) COST — lower is better; (3) STEP COUNT — lower is better. A change is KEPT only if it raises the " +
      "composite score, so a small eval gain beats a cost saving, but among eval-neutral changes the cheaper " +
      "/ fewer-step one wins."
  );
  if (incumbent) {
    L.push("");
    L.push(`# Current skill scores (incumbent — round ${incumbent.round})`);
    L.push(`- eval:      ${f4(incumbent.scores.eval)}`);
    L.push(`- cost:      ${f4(incumbent.scores.cost)}`);
    L.push(`- steps:     ${f4(incumbent.scores.steps)}`);
    L.push(`- composite: ${f4(incumbent.scores.composite)}`);
  }
  L.push("");
  L.push("# Change history (oldest first)");
  if (!attempts.length) L.push("(none yet)");
  for (const e of attempts) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round} — ${verdict}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.d_composite != null)
      L.push(
        `delta vs incumbent: eval ${sd(e.d_eval)}, cost ${sd(e.d_cost)}, steps ${sd(e.d_steps)}, composite ${sd(e.d_composite)}`
      );
    if (e.note) L.push(`note: ${e.note}`);
  }
  L.push("");
  L.push(
    "Make ONE focused change to the skill that you expect to raise the composite score. Do NOT repeat a change " +
      "that was REJECTED above. Never leave a broken reference (a pointer to a file you removed)."
  );
  return L.join("\n");
}

export async function runLoop() {
  const cfg = loadConfig();
  const skillDir = path.resolve(arg("--skill-dir", path.join(ROOT, "demo", "seed-skill-clean")));
  const suiteName = arg("--suite");
  const holdoutName = arg("--holdout");
  if (!suiteName) {
    console.error("Usage: node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>] [--rounds N] [--model <id>] [--mutator-model <id>] [--replicates N] [--sandbox none|omnigent] [--keep]");
    process.exit(1);
  }

  const rounds = Number(arg("--rounds", cfg.rounds));
  const model = arg("--model", cfg.model);
  const replicates = Number(arg("--replicates", cfg.replicates));
  const mutatorModel = arg("--mutator-model", cfg.mutatorModel);
  const keep = hasArg("--keep");
  const sandboxMode = arg("--sandbox", cfg.sandbox);
  const weights = { wCost: cfg.score.wCost, wSteps: cfg.score.wSteps };
  const minImprovement = cfg.score.minImprovement;
  const concurrency = cfg.concurrency;
  const maxTurns = cfg.maxTurns;

  assertModelPriced(cfg, model);
  const launcher = makeLauncher({ ...cfg, sandbox: sandboxMode });
  const suite = resolveSuite(cfg, suiteName);
  const holdout = holdoutName ? resolveSuite(cfg, holdoutName) : null;

  const db = openDb(DB_PATH);
  fs.mkdirSync(EVALS_DIR, { recursive: true });

  // Evaluate ONE genome against ONE suite, persisting to the DB. Cache-hits a complete evaluation;
  // resumes a 'running' one (re-runs only its not-yet-complete cells). Returns the evalId.
  async function ensureEvaluated(hash, s, parentHash) {
    const identity = { genomeHash: hash, suiteId: s.suiteId, split: s.split, model, replicates };
    const found = db.completeEvaluation(identity);
    if (found && found.status === "complete") return found.evalId; // pure cache hit

    const workDir =
      found?.evalId
        ? db.evaluationById(found.evalId).artifacts_dir
        : path.join(EVALS_DIR, `${hash.slice(0, 16)}__${s.suiteId ?? s.split ?? "default"}`);

    const evalId =
      found?.evalId ??
      db.insertEvaluation({
        genomeHash: hash,
        suiteId: s.suiteId,
        split: s.split,
        model,
        replicates,
        conditions: ["skill"],
        tasks: s.tasks.map((t) => t.id),
        artifactsDir: workDir,
      });

    // Resume: skip cells already 'complete' (re-run pending + previously-failed).
    const skip = db
      .cellsFor(evalId)
      .filter((c) => c.status === "complete")
      .map((c) => ({ condition: c.condition, task: c.task, replicate: c.replicate }));

    const onCell = (u) => {
      const cell = { condition: u.condition, task: u.task, replicate: u.replicate };
      if (u.status === "complete") db.ingestCellTests(evalId, cell, { scoreSum: u.scoreSum, total: u.total, tests: u.tests });
      else if (u.metrics) db.writeCellBuild(evalId, cell, u.metrics, u.status);
      else db.setCellStatus(evalId, cell, u.status);
    };

    await evaluate(genomeDir(hash), s.dir, {
      model,
      replicates,
      concurrency,
      maxTurns,
      conditions: ["skill"],
      workDir,
      launcher,
      onCell,
      skip,
    });
    db.finishEvaluation(evalId);
    if (!keep) {
      // Prune the cell artifacts of this evaluation once it's settled (design open-decision 1: keep
      // for the active run, prune completed). The DB rows survive; --keep retains all for debugging.
      try {
        fs.rmSync(path.join(workDir, "cells"), { recursive: true, force: true });
      } catch {}
    }
    return evalId;
  }

  console.log(`skill mutator v2 — hill-climb on composite (eval > cost > steps), self-contained (no skill-eval at runtime)`);
  console.log(`model=${model} replicates=${replicates} rounds=${rounds} mutator=${mutatorModel} sandbox=${launcher.mode}`);
  console.log(`weights: wCost=${weights.wCost} wSteps=${weights.wSteps}  minImprovement=${minImprovement}`);
  console.log(`suite=${suiteName}${holdout ? `  holdout=${holdoutName} (report only)` : ""}`);

  // Round 0: the seed. Its cost/steps set the normalization reference.
  const seedHash = commitGenome(skillDir).hash;
  db.insertGenome(seedHash, null);
  const runId = deriveRunId({ suite: suiteName, holdout: holdoutName, model, replicates, weights, seedHash });

  let attempts = db.attemptsFor(runId);
  let ref;
  if (!attempts.length) {
    db.startRun({ id: runId, suite: suiteName, holdout: holdoutName, model, mutatorModel, replicates, weights, seedHash, status: "running" });
    const seedEval = await ensureEvaluated(seedHash, suite, null);
    const seedRaw = scoreEvaluation(db, cfg, seedEval, { cost: 1, steps: 1 }, weights); // raw eval/cost/steps
    ref = { cost: seedRaw.cost ?? 1, steps: seedRaw.steps ?? 1 };
    db.updateRunRef(runId, { seedHash, refCost: ref.cost, refSteps: ref.steps });
    const seedScores = scoreEvaluation(db, cfg, seedEval, ref, weights);
    db.recordAttempt({ runId, round: 0, candidateHash: seedHash, parentHash: null, summary: "seed", reasoning: null, scores: seedScores, deltas: null, accepted: true });
    console.log(`\nround 0 (seed ${seedHash.slice(0, 12)}): eval ${f4(seedScores.eval)}  cost ${f4(seedScores.cost)}  steps ${f4(seedScores.steps)}  composite ${f4(seedScores.composite)}`);
    attempts = db.attemptsFor(runId);
  } else {
    const run = db.runById(runId);
    ref = { cost: run.ref_cost ?? 1, steps: run.ref_steps ?? 1 };
    console.log(`\nresuming — ${attempts.length} prior round(s) in run ${runId}`);
  }

  const incumbentFrom = (rows) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const e = rows[i];
      if (e.accepted && e.candidate_hash) {
        return { round: e.round, candidateHash: e.candidate_hash, scores: { eval: e.eval, cost: e.cost, steps: e.steps, composite: e.composite } };
      }
    }
    return null;
  };
  let incumbent = incumbentFrom(attempts);
  let startRound = attempts[attempts.length - 1].round + 1;

  for (let r = startRound; r <= rounds; r++) {
    fs.writeFileSync(BRIEFING_FILE, renderForAgent(db.attemptsFor(runId), incumbent));
    const candidateDir = path.join(WORK_DIR, `round-${r}`);
    const m = await mutate(genomeDir(incumbent.candidateHash), candidateDir, { historyFile: BRIEFING_FILE, model: mutatorModel, launcher });

    if (!m.ok) {
      db.recordAttempt({ runId, round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `mutate failed: ${m.reason}` });
      console.log(`\nround ${r}: REJECTED — mutate failed (${m.reason})`);
      continue;
    }

    const refs = checkReferences(candidateDir);
    if (!refs.ok) {
      const why = refs.broken.map((b) => `${b.kind}:${b.ref}`).join("; ");
      db.recordAttempt({ runId, round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, accepted: false, note: `broken reference: ${why}` });
      console.log(`\nround ${r}: REJECTED — broken reference (${why})`);
      continue;
    }

    const cand = commitGenome(candidateDir);
    if (cand.hash === incumbent.candidateHash) {
      db.recordAttempt({ runId, round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: incumbent.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change" });
      console.log(`\nround ${r}: REJECTED — change was a no-op`);
      continue;
    }
    db.insertGenome(cand.hash, incumbent.candidateHash);

    // Record the round NOW (before eval) so the dashboard shows a live node; settle the verdict after.
    db.recordAttempt({ runId, round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning });

    const candEval = await ensureEvaluated(cand.hash, suite, incumbent.candidateHash);
    const s = scoreEvaluation(db, cfg, candEval, ref, weights);
    const deltas = {
      eval: s.eval - incumbent.scores.eval,
      cost: s.cost - incumbent.scores.cost,
      steps: s.steps - incumbent.scores.steps,
      composite: s.composite - incumbent.scores.composite,
    };
    const accepted = deltas.composite > minImprovement;
    db.setAttemptOutcome(runId, r, { scores: s, deltas, accepted });

    console.log(`\nround ${r} (${cand.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
    console.log(`  eval ${f4(s.eval)} (${sd(deltas.eval)})  cost ${f4(s.cost)} (${sd(deltas.cost)})  steps ${f4(s.steps)} (${sd(deltas.steps)})  composite ${f4(s.composite)} (${sd(deltas.composite)})`);
    if (accepted) {
      incumbent = { round: r, candidateHash: cand.hash, scores: s };
      console.log(`  KEEP — composite improved`);
    } else {
      console.log(`  REJECT — composite did not improve (next round mutates the last kept incumbent)`);
    }
  }

  // Champion + optional generalization report.
  const champ = incumbent;
  console.log(`\nchampion: round ${champ.round} ${champ.candidateHash.slice(0, 12)}  composite ${f4(champ.scores.composite)} (eval ${f4(champ.scores.eval)}, cost ${f4(champ.scores.cost)}, steps ${f4(champ.scores.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidateHash)}`);

  if (holdout) {
    const seedHoldEval = scoreEvaluation(db, cfg, await ensureEvaluated(seedHash, holdout, null), ref, weights).eval;
    const champHoldEval = scoreEvaluation(db, cfg, await ensureEvaluated(champ.candidateHash, holdout, null), ref, weights).eval;
    const seedOptEval = db.attemptsFor(runId)[0].eval;
    const dOpt = champ.scores.eval - seedOptEval;
    const dHold = champHoldEval - seedHoldEval;
    console.log(`\ngeneralization (report only): eval improvement on ${suiteName} ${sd(dOpt)} vs on held-out ${holdoutName} ${sd(dHold)}  (gap ${sd(dOpt - dHold)})`);
    if (dOpt - dHold > Math.max(0.02, 0.5 * Math.abs(dOpt))) console.log(`  ⚠ the gain does not transfer well to held-out tasks — the suite may be too narrow / overfit.`);
  }

  db.finishRun(runId, "complete");
  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLoop();
}
