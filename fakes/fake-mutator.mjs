#!/usr/bin/env node
// Deterministic, zero-spend stand-in for the mutator agent (SKILL_EVAL_MUTATOR_BIN). Implements the
// single-change contract: `mutate --out <dir> --history <file>` -> edit the PRE-STAGED skill dir in
// place (the loop copies the base parent in before spawning) and print {"summary","reasoning"} JSON.
//
// It plays a scripted hill-climb against the demo clean-normalize genome so the loop exercises every
// path deterministically:
//   1. if a normalization rule is missing from rules.json -> enable it          (eval improves -> KEPT)
//   2. else if no guide.md -> split the rule definitions out of SKILL.md into a linked guide.md
//      (a MULTI-FILE change: SKILL.md shrinks -> cost drops -> KEPT with a >1-file genome)
//   3. else if SKILL.md has a "<!-- filler" line          -> delete it          (cost drops  -> KEPT)
//   4. else                                                -> remove a rule      (eval drops  -> REJECTED)
// so you see eval-driven keeps, a kept multi-file restructuring, cost-driven keeps, then a regression
// rejected with a negative delta.
//
// Told that its previous try was a repeat (the briefing's "Make a materially different change"), it appends
// a filler line instead, so the loop's duplicate retry yields a new genome. SKILL_EVAL_FAKE_REPEAT=1 makes
// it repeat itself anyway. When the briefing asks for an "objective" field it adds one.
//
// SKILL_EVAL_FAKE_ORPHAN=1 additionally scripts the critic's fix-retry path: the first mutate creates
// an UNREFERENCED notes.md (an orphan the reachability check must flag); the loop hands the complaint
// back via --feedback and the fake then wires notes.md into SKILL.md's reference chain.

import fs from "node:fs";
import path from "node:path";

const RULES = ["trim", "lower", "dropblank", "dedupe"];

function args() {
  const a = process.argv.slice(2);
  const flags = {};
  // A repeated flag (--ref <dir> --ref <dir>) accumulates into an array; single flags stay scalar.
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith("--")) continue;
    const k = a[i].slice(2);
    const v = a[++i];
    if (k in flags) flags[k] = [].concat(flags[k], v);
    else flags[k] = v;
  }
  return { sub: a[0], flags };
}

let briefing = "";

function emit(summary, reasoning) {
  const objective = briefing.includes('"objective"') ? { objective: `fake objective behind: ${summary}` } : {};
  process.stdout.write(JSON.stringify({ summary, reasoning, ...objective }) + "\n");
  process.exit(0);
}

function readRules(dir) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, "rules.json"), "utf-8"));
    return Array.isArray(r) ? r : [];
  } catch {
    return [];
  }
}

function mutate({ out: outDir, history, ref, feedback }) {
  const refs = ref == null ? [] : [].concat(ref);
  try { briefing = fs.readFileSync(history, "utf-8"); } catch {}

  // Critic fix-retry (--feedback): the working dir IS our previous attempt. The only scripted
  // breakage is the env-gated orphan below — fix it by wiring notes.md into SKILL.md.
  if (feedback) {
    const skillPath = path.join(outDir, "SKILL.md");
    const notes = path.join(outDir, "notes.md");
    if (fs.existsSync(notes) && !fs.readFileSync(skillPath, "utf-8").includes("notes.md")) {
      fs.appendFileSync(skillPath, "\nOperator notes live in [notes.md](notes.md).\n");
      emit("fix: reference notes.md from SKILL.md", "the critic flagged notes.md as an orphan; a link from SKILL.md makes it reachable.");
    }
    emit("fix: nothing to fix", "no scripted fix applies; returning the attempt unchanged.");
  }

  // Env-gated orphan scenario: create an UNREFERENCED notes.md once — the reachability critic must
  // flag it and the loop must hand it back via --feedback (handled above).
  if (process.env.SKILL_EVAL_FAKE_ORPHAN === "1" && !fs.existsSync(path.join(outDir, "notes.md"))) {
    fs.writeFileSync(path.join(outDir, "notes.md"), "# Notes\n\nEdge cases observed in the training data.\n");
    emit("add notes.md with training observations", "captures observations in a new file (deliberately left unreferenced to exercise the critic).");
  }

  if (briefing.includes("Make a materially different change") && process.env.SKILL_EVAL_FAKE_REPEAT !== "1") {
    fs.appendFileSync(path.join(outDir, "SKILL.md"), `\n<!-- filler ${briefing.length} -->\n`);
    emit("append a filler line (retry after a repeat)", "the previous try reproduced an existing skill; this one is new, if pointless.");
  }

  // v4 merge: if any --ref parents were supplied, adopt the UNION of the base's + every ref's rule
  // sets in one shot. That gives the loop a deterministic "crossover child" for testing without
  // depending on the fake's usual scripted path.
  if (refs.length) {
    const rules1 = readRules(outDir);
    const merged = [...new Set([...rules1, ...refs.flatMap((r) => readRules(r))])];
    if (merged.length !== rules1.length) {
      fs.writeFileSync(path.join(outDir, "rules.json"), JSON.stringify(merged) + "\n");
      const added = merged.filter((r) => !rules1.includes(r));
      emit(
        `crossover: adopt ${refs.length > 1 ? `${refs.length} ref parents'` : "parent2's"} rule${added.length === 1 ? "" : "s"} (${added.join(", ")})`,
        `the ref parent${refs.length > 1 ? "s use" : " uses"} rules the base lacks; taking the union should either raise eval (more normalization coverage) or leave it flat.`
      );
    }
    // No new rule from any ref → fall through to the standard scripted path.
  }

  // Scratch path (loop.js --scratch): the staged skill is a frontmatter-only stub with an empty
  // body. Author the minimal viable skill as ONE change — a body that references rules.json plus
  // the first rule — after which the standard scripted hill-climb below takes over. No-ops for the
  // demo genome, whose SKILL.md already references rules.json.
  const skillPath = path.join(outDir, "SKILL.md");
  if (!fs.readFileSync(skillPath, "utf-8").includes("rules.json")) {
    fs.appendFileSync(
      skillPath,
      "\nYou normalize messy CSV files into a clean, canonical form.\n\n" +
        "The exact normalization rules to apply are listed in `./skill/rules.json` — a JSON array of rule\n" +
        "names bundled with this skill. Read it and apply **each listed rule**, in this order:\n\n" +
        "- `trim` — strip leading and trailing whitespace from every field.\n\n" +
        "Read the input CSV, apply every listed rule to every row, and write the cleaned result.\n"
    );
    fs.writeFileSync(path.join(outDir, "rules.json"), JSON.stringify(["trim"]) + "\n");
    emit(
      "author the initial skill: a rules.json-driven normalization pipeline (trim)",
      "the seed is an empty stub; writing the minimal viable method (read rules.json, apply each rule) gives later rounds a base to extend."
    );
  }

  const rulesPath = path.join(outDir, "rules.json");
  const rules = readRules(outDir);
  const missing = RULES.find((r) => !rules.includes(r));
  if (missing) {
    rules.push(missing);
    fs.writeFileSync(rulesPath, JSON.stringify(rules) + "\n");
    emit(`enable the "${missing}" normalization rule`, `${missing} is in the canonical pipeline but missing from rules.json, so the skill under-normalizes; enabling it should raise eval.`);
  }

  // Multi-file restructuring: move the rule-definition bullets out of SKILL.md into a linked
  // guide.md. fake-claude's cost tracks SKILL.md's byte size, so the shrunken entry point makes this
  // a genuinely KEPT change that leaves the champion genome with more than one file.
  const guidePath = path.join(outDir, "guide.md");
  if (!fs.existsSync(guidePath)) {
    const all = fs.readFileSync(skillPath, "utf-8").split("\n");
    const isRuleBullet = (l) => /^- `(trim|lower|dropblank|dedupe)`/.test(l);
    const bullets = all.filter(isRuleBullet);
    if (bullets.length) {
      const rest = all.filter((l) => !isRuleBullet(l));
      const at = rest.findIndex((l) => l.includes("in this order:"));
      rest.splice(at >= 0 ? at + 1 : rest.length, 0, "", "The rule definitions live in [guide.md](guide.md) — read it and apply them in that order.");
      fs.writeFileSync(guidePath, "# Rule definitions\n\nApply in this order:\n\n" + bullets.join("\n") + "\n");
      fs.writeFileSync(skillPath, rest.join("\n"));
      emit(
        "split the rule definitions out of SKILL.md into a linked guide.md",
        "reference material moves out of the always-inlined SKILL.md body into a file read on demand; SKILL.md shrinks so cost drops with behavior unchanged."
      );
    }
  }

  const lines = fs.readFileSync(skillPath, "utf-8").split("\n");
  const idx = lines.findIndex((l) => l.includes("<!-- filler"));
  if (idx >= 0) {
    lines.splice(idx, 1);
    fs.writeFileSync(skillPath, lines.join("\n"));
    emit("delete a filler line from SKILL.md", "the line carries no instruction; removing it shrinks the skill body and lowers cost without changing behavior.");
  }

  // Nothing left to improve -> try removing a rule (a regression, to be rejected).
  if (rules.length > 0) {
    const dropped = rules.pop();
    fs.writeFileSync(rulesPath, JSON.stringify(rules) + "\n");
    emit(`remove the "${dropped}" rule (experiment)`, `testing whether ${dropped} is load-bearing; expected to lower eval.`);
  }
  emit("no-op", "nothing left to change.");
}

// Deterministic meta-skill update (pipeline §3): count verdicts in the attempt log and write a
// fixed-shape lessons file, so the loop's meta-skill path is exercised with zero spend.
function metaSkill({ history, out }) {
  let text = "";
  try { text = fs.readFileSync(history, "utf-8"); } catch {}
  const kept = (text.match(/^## .*— (?:WIN|TIE|KEPT)/gm) || []).length;
  const rejected = (text.match(/^## .*— REJECTED/gm) || []).length;
  fs.writeFileSync(
    out,
    `- so far ${kept} attempt(s) were KEPT and ${rejected} REJECTED on this suite.\n` +
      `- (fake lesson) enabling missing normalization rules gets kept; removing rules gets rejected.\n`
  );
  process.exit(0);
}

const { sub, flags } = args();
if (sub === "mutate") mutate(flags);
else if (sub === "meta") metaSkill(flags);
else {
  process.stderr.write(`fake-mutator: unknown subcommand ${sub}\n`);
  process.exit(2);
}
