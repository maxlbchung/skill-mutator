// The optimization loop: greedy hill-climb with a memory of failures, driving skill-eval as a tool.
//
//   round 0 : evaluate the seed; its cost/steps become the normalization reference.
//   round r : a single agent (seeing the full change history) makes ONE change -> a candidate genome.
//             Reject if it breaks a reference (cheap, no eval). Otherwise evaluate it on the suite and
//             score it (composite = eval - wCost*cost - wSteps*steps). KEEP iff the composite improved
//             by more than minImprovement; else REJECT. A rejected change is discarded and logged with
//             its (negative) per-metric delta; the next round mutates the LAST KEPT incumbent again.
//
// Optional --holdout suite is evaluated ONLY for an end-of-run generalization report (the train-vs-
// holdout eval gap) — it never gates or steers the search.
//
//   node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>]
//        [--rounds N] [--model <id>] [--mutator-model <id>] [--replicates N] [--keep]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb, loadEvalConfig, withOverrides, DATA_DIR, DB_PATH, loadSuite, reconcileAbandoned } from "./skill-eval.js";
import { commitGenome, genomeDir } from "./genome.js";
import { runEvalSession, completeSessionFor } from "./eval.js";
import { mutate } from "./mutate.js";
import { checkReferences } from "./critic.js";
import { scoreSession } from "./score.js";
import { loadHistory, saveHistory, appendEntry, currentIncumbent, renderForAgent } from "./history.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Pin the baseline freshness window open so the seed's round-0 control (skill-eval measures it once)
// never ages out and gets re-measured mid-run — keeps every candidate's skill cells cheap.
const PINNED_BASELINE_ISO = "1970-01-01T00:00:00.000Z";

const arg = (n, fb = null) => {
  const i = process.argv.indexOf(n);
  return i === -1 ? fb : process.argv[i + 1];
};
const hasArg = (n) => process.argv.includes(n);
const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));
const sd = (x) => (x == null ? "n/a" : (Number(x) >= 0 ? "+" : "") + Number(x).toFixed(4));

function loadMutatorConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf-8"));
  } catch {
    return {};
  }
}

function resolveSuite(mu, name) {
  const dir = mu.suites?.[name];
  if (!dir) {
    console.error(`unknown suite "${name}" (config.suites: ${Object.keys(mu.suites ?? {}).join(", ") || "none"})`);
    process.exit(1);
  }
  const abs = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
  return { dir: abs, ...loadSuite(abs) };
}

export async function runLoop() {
  const mu = loadMutatorConfig();
  const skillDir = path.resolve(arg("--skill-dir", path.join(ROOT, "demo", "seed-skill-clean")));
  const suiteName = arg("--suite");
  const holdoutName = arg("--holdout");
  if (!suiteName) {
    console.error("Usage: node scripts/loop.js [--skill-dir <seed>] --suite <name> [--holdout <name>] [--rounds N] [--model <id>] [--mutator-model <id>] [--replicates N] [--keep]");
    process.exit(1);
  }

  const rounds = Number(arg("--rounds", mu.rounds ?? 8));
  const model = arg("--model", mu.model ?? "claude-haiku-4-5-20251001");
  const replicates = Number(arg("--replicates", mu.replicates ?? 5));
  const mutatorModel = arg("--mutator-model", mu.mutatorModel ?? "claude-opus-4-8");
  const keep = hasArg("--keep");
  const weights = { wCost: mu.score?.wCost ?? 0.1, wSteps: mu.score?.wSteps ?? 0.02 };
  const minImprovement = mu.score?.minImprovement ?? 0.0;

  const cfg = withOverrides(loadEvalConfig(), { models: [model], replicates });
  const suite = resolveSuite(mu, suiteName);
  const holdout = holdoutName ? resolveSuite(mu, holdoutName) : null;
  const fit = { model };

  const db = openDb(DB_PATH);
  const recovered = await reconcileAbandoned(db);
  if (recovered.length) console.log(`recovered ${recovered.length} abandoned session(s)`);

  const briefingFile = path.join(DATA_DIR, ".briefing.md");
  const nowIso = () => new Date().toISOString();

  async function ensureEvaluated(hash, s, parentHash) {
    const existing = completeSessionFor(db, hash, s.suiteId, s.split);
    if (existing) return existing.id;
    const sess = await runEvalSession(db, cfg, genomeDir(hash), { suiteDir: s.dir, parentHash, baselineMaxAgeIso: PINNED_BASELINE_ISO, keep });
    return sess.id;
  }

  console.log(`skill mutator — hill-climb on composite (eval > cost > steps), driving skill-eval as a tool`);
  console.log(`model=${model} replicates=${replicates} rounds=${rounds} mutator=${mutatorModel}`);
  console.log(`weights: wCost=${weights.wCost} wSteps=${weights.wSteps}  minImprovement=${minImprovement}`);
  console.log(`suite=${suiteName}${holdout ? `  holdout=${holdoutName} (report only)` : ""}`);

  const history = loadHistory();

  // Round 0: the seed. Its cost/steps set the normalization reference (kept in meta for the whole run).
  const seedHash = commitGenome(skillDir).hash;
  let ref;
  if (!history.meta) {
    const seedSession = await ensureEvaluated(seedHash, suite, null);
    const seedRaw = scoreSession(db, cfg, seedSession, { cost: 1, steps: 1 }, weights, fit); // raw eval/cost/steps
    ref = { cost: seedRaw.cost ?? 1, steps: seedRaw.steps ?? 1 };
    const seedScores = scoreSession(db, cfg, seedSession, ref, weights, fit);
    history.meta = { suite: suiteName, model, weights, ref, seedHash, createdAt: nowIso() };
    appendEntry(history, { round: 0, candidateHash: seedHash, parentHash: null, summary: "seed", reasoning: null, scores: seedScores, deltas: null, accepted: true });
    console.log(`\nround 0 (seed ${seedHash.slice(0, 12)}): eval ${f4(seedScores.eval)}  cost ${f4(seedScores.cost)}  steps ${f4(seedScores.steps)}  composite ${f4(seedScores.composite)}`);
  } else {
    ref = history.meta.ref;
    console.log(`\nresuming — ${history.entries.length} prior round(s) in history`);
  }

  let incumbent = currentIncumbent(history);
  let startRound = history.entries[history.entries.length - 1].round + 1;

  for (let r = startRound; r <= rounds; r++) {
    fs.writeFileSync(briefingFile, renderForAgent(history));
    const candidateDir = path.join(DATA_DIR, "mutator-work", `round-${r}`);
    const m = await mutate(genomeDir(incumbent.candidateHash), candidateDir, { historyFile: briefingFile, model: mutatorModel });

    if (!m.ok) {
      appendEntry(history, { round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: null, deltas: null, accepted: false, note: `mutate failed: ${m.reason}` });
      console.log(`\nround ${r}: REJECTED — mutate failed (${m.reason})`);
      continue;
    }

    const refs = checkReferences(candidateDir);
    if (!refs.ok) {
      const why = refs.broken.map((b) => `${b.kind}:${b.ref}`).join("; ");
      appendEntry(history, { round: r, candidateHash: null, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: null, deltas: null, accepted: false, note: `broken reference: ${why}` });
      console.log(`\nround ${r}: REJECTED — broken reference (${why})`);
      continue;
    }

    const cand = commitGenome(candidateDir);
    if (cand.hash === incumbent.candidateHash) {
      appendEntry(history, { round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: incumbent.scores, deltas: { eval: 0, cost: 0, steps: 0, composite: 0 }, accepted: false, note: "no change" });
      console.log(`\nround ${r}: REJECTED — change was a no-op`);
      continue;
    }

    const candSession = await ensureEvaluated(cand.hash, suite, incumbent.candidateHash);
    const s = scoreSession(db, cfg, candSession, ref, weights, fit);
    const deltas = {
      eval: s.eval - incumbent.scores.eval,
      cost: s.cost - incumbent.scores.cost,
      steps: s.steps - incumbent.scores.steps,
      composite: s.composite - incumbent.scores.composite,
    };
    const accepted = deltas.composite > minImprovement;
    appendEntry(history, { round: r, candidateHash: cand.hash, parentHash: incumbent.candidateHash, summary: m.summary, reasoning: m.reasoning, scores: s, deltas, accepted });

    console.log(`\nround ${r} (${cand.hash.slice(0, 12)}): ${m.summary ?? "(no summary)"}`);
    console.log(`  eval ${f4(s.eval)} (${sd(deltas.eval)})  cost ${f4(s.cost)} (${sd(deltas.cost)})  steps ${f4(s.steps)} (${sd(deltas.steps)})  composite ${f4(s.composite)} (${sd(deltas.composite)})`);
    if (accepted) {
      incumbent = currentIncumbent(history);
      console.log(`  KEEP — composite improved`);
    } else {
      console.log(`  REJECT — composite did not improve (next round mutates the last kept incumbent)`);
    }
  }

  // Champion + optional generalization report.
  const champ = currentIncumbent(history);
  console.log(`\nchampion: round ${champ.round} ${champ.candidateHash.slice(0, 12)}  composite ${f4(champ.scores.composite)} (eval ${f4(champ.scores.eval)}, cost ${f4(champ.scores.cost)}, steps ${f4(champ.scores.steps)})`);
  console.log(`genome: ${genomeDir(champ.candidateHash)}`);

  if (holdout) {
    const seedHoldEval = scoreSession(db, cfg, await ensureEvaluated(history.meta.seedHash, holdout, null), ref, weights, fit).eval;
    const champHoldEval = scoreSession(db, cfg, await ensureEvaluated(champ.candidateHash, holdout, null), ref, weights, fit).eval;
    const seedOptEval = history.entries[0].scores.eval;
    const dOpt = champ.scores.eval - seedOptEval;
    const dHold = champHoldEval - seedHoldEval;
    console.log(`\ngeneralization (report only): eval improvement on ${suiteName} ${sd(dOpt)} vs on held-out ${holdoutName} ${sd(dHold)}  (gap ${sd(dOpt - dHold)})`);
    if (dOpt - dHold > Math.max(0.02, 0.5 * Math.abs(dOpt))) console.log(`  ⚠ the gain does not transfer well to held-out tasks — the suite may be too narrow / overfit.`);
  }

  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLoop();
}
