// Round Analysis — the detail view for ONE round of a run, modelled on skill-eval's Report page and able
// to show MULTIPLE models. The server returns byModel[] (every model that produced a complete eval of the
// candidate genome on the TRAIN suite); the page renders the metrics bars and per-test grid as one column
// group per model and a labelled cell matrix per model. Validation (valByModel[], --val runs) AND test
// (testByModel[]/testScore, the on-demand test timeline) render ALONGSIDE train in every section — score
// grid columns, extra metric bars, extra per-field columns, extra cell blocks — so all three suites are
// always visible together rather than behind a split toggle. Test appears only on rounds a "Run test"
// measured (report-only, so its Δ is vs the seed, not the gate incumbent); its sections are omitted otherwise.
// Top to bottom: Score & verdict · Mutation (summary + reasoning + diff) · Metrics (THIS round's cells
// only — no other rounds) · Per-test · Cells. The no-skill baseline is NEVER shown with a round: it is
// its own entry in the round picker (round=baseline) rendering its own standalone view (scores · metrics
// · control cells) from the run detail's baseline. Cross-round scatter lives on the Comparison page.

import { el, api, f4, f2, fmtUsd, rowCost, shortModel, dispRound } from "../lib/util.js";
import { dropdown, segToggle, computeStats } from "../lib/charts.js";
import { verdict, scoreGrid, scoreGridSplits, cellGrid, openCellDrawer, failNote, partialWarn } from "../lib/components.js";

export const live = false;

const COMPARE_METRICS = [
  { key: "eval", label: "Eval score", fmt: (v) => v.toFixed(3) },
  { key: "cost", label: "Cost (weighted tokens)", fmt: (v) => fmtUsd(v) },
  { key: "steps", label: "Steps (tool calls)", fmt: (v) => v.toFixed(1) },
];

function resolveRound(store, params) {
  // round=baseline only resolves when THIS run measured one — otherwise (e.g. after switching run while
  // on the baseline view) fall through to the default round so the page never dead-ends.
  if (params.round === "baseline") { if (store.run?.baseline) return "baseline"; }
  else if (params.round != null && params.round !== "") return Number(params.round);
  const champ = store.run?.run?.champion?.round;
  if (champ != null) return champ;
  const withHash = (store.run?.attempts || []).filter((a) => a.candidate_hash);
  return withHash.length ? withHash[withHash.length - 1].round : 0;
}

export async function render(root, ctx) {
  const { store, params } = ctx;
  root.innerHTML = "";
  if (!store.runId) { root.append(el("div", { class: "empty" }, "no run selected — pick a skill and run above.")); return; }
  const round = resolveRound(store, params);
  if (round === "baseline") { buildBaselinePage(root, ctx); return; }
  let view;
  const seqQ = params.seq != null && params.seq !== "" ? `&seq=${encodeURIComponent(params.seq)}` : "";
  try { view = await api(`/api/round/${store.runId}/${round}?split=${encodeURIComponent(params.split || "")}${seqQ}`); }
  catch (e) { root.append(el("div", { class: "empty" }, `could not load round ${round}: ${e?.message || e}`)); return; }
  buildPage(root, ctx, view);
}

// The round picker, shared by the round view and the baseline view. The no-skill baseline is a pickable
// entry of its OWN (round=baseline) — its data is never mixed into a round's view.
function makeRoundPicker(ctx, rounds, currentKey, split) {
  const items = [];
  if (ctx.store.run?.baseline) items.push({ key: "baseline", label: "baseline · no skill" });
  // One entry per round: a new server already dedupes to the round's representative; an old one still
  // returns a row per sibling, so collapse to the first seen (which, ordered by sequence, is c0).
  const seen = new Set();
  for (const r of rounds) {
    if (seen.has(r.round)) continue;
    seen.add(r.round);
    const multi = r.siblingCount > 1;
    items.push({
      key: String(r.round),
      label: `round ${dispRound(r.round)}${r.round === 0 ? " (seed)" : ""}${r.candidate_hash ? "" : " · no genome"}${r.accepted === true ? " · kept" : r.accepted === false ? " · reject" : ""}${multi ? ` · ${r.siblingCount} cand` : ""}`,
    });
  }
  return dropdown({
    label: "round", multi: false, groupsDefs: [{ items }],
    isOn: (k) => k === currentKey,
    pick: (k) => ctx.go("run", { run: ctx.store.runId, round: k, split }),
    summarize: () => (currentKey === "baseline" ? "baseline" : `round ${dispRound(Number(currentKey))}`),
    onChange: () => {},
  });
}

function buildPage(root, ctx, view) {
  const a = view.attempt;
  const v = verdict(a);
  const pricing = ctx.store.cfg?.pricing || null;
  const byModel = view.byModel || [];
  const multiModel = byModel.length > 1;
  const modelsLabel = byModel.length ? byModel.map((b) => shortModel(b.model)).join(", ") : shortModel(view.run.model);
  // The VALIDATION side (runs gated on a --val suite): per-model rollups from the round view, plus the
  // attempt's averaged validation scores/deltas from the run detail already in the store (the same block
  // the timeline card + popup read — computed once server-side, so all three views agree). Both are
  // absent on val-less runs / an old (pre-restart) server, hiding every validation section below.
  const valByModel = view.valByModel || [];
  const valSuiteId = view.valSuiteId || null;
  // The TEST side (the on-demand test timeline): per-model rollups + the averaged test score block, both
  // from the round view. Always rendered alongside train + validation when this genome was tested (a
  // "Run test" measured it), consistent with validation — never a split toggle. Absent (empty / null) on
  // rounds that were never tested, or against an old (pre-restart) server that doesn't send these fields.
  const testByModel = view.testByModel || [];
  const testSuiteId = view.testSuiteId || null;
  const testScore = view.testScore || null;
  const storeA = (ctx.store.run?.attempts || []).find((x) => x.round === a.round && (x.sequence ?? 0) === (a.sequence ?? 0));
  const aVal = storeA?.val ?? null;

  // Headline eval score for the CURRENT split — surfaced in the banner so flipping train↔test visibly
  // moves a number up top. The verdict, Δ-gate and diff below are train-only and never change with the
  // split, so without this the toggle re-renders to a near-identical above-the-fold view and looks inert.
  const splitEvals = byModel.map((bm) => ({ model: bm.model, score: headlineEval(bm.eval), state: evalState(bm.eval) }));
  const evalHeadline = splitEvals.length
    ? splitEvals.map((s) => (multiModel ? `${shortModel(s.model)} ` : "") + (s.state === "ok" ? s.score.toFixed(3) : s.state === "failed" ? "failed" : "–")).join("  ·  ")
    : "–";

  // ── header ──
  const roundPicker = makeRoundPicker(ctx, view.rounds, String(a.round), view.split);
  // Each split option names its ACTUAL suite (train · logic-train / test · logic-test) — "train"/"test"
  // alone doesn't say which suite the cells below came from.
  const splitPicker = view.splits.length > 1
    ? segToggle({ label: "split", options: view.splits.map((s) => ({ key: s, label: `${s} · ${view.suiteBySplit?.[s] || "?"}` })), current: () => view.split, pick: (k) => ctx.go("run", { run: ctx.store.runId, round: a.round, split: k }), onChange: () => {} })
    : el("div", { class: "dd" }, el("div", { class: "dd-label" }, "split"), el("div", { class: "split-pill" }, `${view.split} · ${view.suiteId || "—"}`));
  // Candidate switcher for a multi-candidate round (branching/population): flip c0 ↔ c1 in place. Absent
  // on greedy rounds and on an old (pre-restart) server that doesn't yet send `siblings`.
  const sibPicker = view.siblings && view.siblings.length > 1
    ? segToggle({
        label: "candidate",
        options: view.siblings.map((s) => ({ key: String(s.sequence), label: `c${s.sequence}${s.accepted === true ? " ✓" : s.accepted === false ? " ✗" : ""}` })),
        current: () => String(a.sequence ?? 0),
        pick: (k) => ctx.go("run", { run: ctx.store.runId, round: a.round, split: view.split, seq: k }),
        onChange: () => {},
      })
    : null;

  root.append(el("div", { class: "ra-header" },
    el("div", { class: `banner ${v.cls === "reject" ? "failed" : ""}` },
      el("div", { class: "banner-info" },
        el("div", {}, el("strong", {}, view.run.skill_name), `  ·  round ${dispRound(a.round)}${a.round === 0 ? " (seed)" : ""}  `, el("span", { class: `badge ${v.vcls}` }, v.label),
          el("span", { class: "ra-eval-pill", title: `mean eval score on ${view.suiteId || "this suite"} (the ${view.split} split) — use the “split” toggle to compare` }, `${view.suiteId || view.split} eval ${evalHeadline}`)),
        el("div", { class: "sub mono" }, a.candidate_hash ? a.candidate_hash.slice(0, 28) : "(no genome)", `  ·  ${view.suiteId || "—"} · ${multiModel ? "models" : "model"} ${modelsLabel}`))),
    el("div", { class: "ra-pickers" }, roundPicker, sibPicker, splitPicker)));

  // ── Score & verdict (top) — train + validation side by side when the run gates on a validation suite ──
  // A candidate rejected on the validation gate has only a validation score (train evals are deferred to
  // validation-selected candidates), so show the grid whenever EITHER a train composite or a validation
  // score exists — a val-only reject is scored, not "not scored".
  root.append(el("div", { class: "section-head" }, "Score & verdict"));
  const hasVal = aVal && aVal.eval != null;
  const hasTest = testScore && testScore.eval != null;
  if (a.composite != null || hasVal || hasTest) {
    // One column per suite that has a score: train (Δ vs the incumbent it was gated against), then
    // validation (also Δ vs incumbent — the KEEP/REJECT gate), then test (report-only, never gates, so
    // its Δ is vs the seed — the same reference the eval-field table uses).
    const cols = [{ label: `train (${view.suiteBySplit?.train || "?"})`, title: "Δ vs the incumbent this candidate was gated against", data: a, round: a.round }];
    if (hasVal) cols.push({ label: `validation (${valSuiteId || aVal.suiteId || "?"})`, title: `the KEEP / REJECT gate${valSuiteId || aVal.suiteId ? ` (${valSuiteId || aVal.suiteId})` : ""} — Δ vs incumbent`, data: aVal, round: a.round });
    if (hasTest) cols.push({ label: `test (${testSuiteId || testScore.suiteId || "?"})`, title: "on-demand · report-only — Δ vs the seed genome", data: testScore, round: a.round });
    const multi = cols.length > 1;
    root.append(el("div", { class: "ra-card", style: cols.length >= 3 ? "max-width:960px" : multi ? "max-width:720px" : "max-width:560px" },
      el("h4", {}, multi
        ? `Δ per suite — ${cols.map((c) => c.label).join(", ")}; the KEEP / REJECT gate runs on validation${hasTest ? ", test is report-only (Δ vs seed)" : ""}`
        : `Δ vs incumbent on ${view.suiteBySplit?.train || "the train suite"} — the KEEP / REJECT gate`),
      multi ? scoreGridSplits(cols) : scoreGrid(a)));
  } else root.append(el("div", { class: "empty" }, a.round === 0 ? "seed genome (round 1) — the starting point, no verdict." : "round not scored (mutation/critic failed before evaluation)."));

  // ── Mutator solve phase (run-scoped, measured once before round 0 — shown on the seed view) ──
  const solve = ctx.store.run?.solve;
  if (a.round === 0 && solve) {
    const card = el("div", { class: "ra-card", style: "max-width:560px" },
      el("h4", {}, `status: ${solve.status ?? "?"} · total mutator spend ${fmtUsd(solve.totalCost)} — every briefing distills from these demonstrations`));
    for (const t of solve.tasks) {
      card.append(el("div", { class: "mono", style: "display:flex;justify-content:space-between;gap:1rem;padding:.15rem 0" },
        el("span", {}, `task ${t.task}`),
        el("span", {}, `best ${t.best == null ? "–" : f2(t.best)} · ${t.attempts} attempt(s) · ${fmtUsd(t.cost)}`)));
    }
    root.append(el("div", { class: "section-head" }, "Mutator solve phase — expert demonstrations (bare task, no skill)"));
    root.append(card);
  }

  // ── Mutation ──
  root.append(el("div", { class: "section-head" }, "Mutation"));
  const isFail = (a.note || "").startsWith("mutate failed") || (a.note || "").startsWith("broken reference") || (a.note || "").startsWith("structural check failed");
  const mut = el("div", { class: "reason" });
  if (a.summary) mut.append(el("div", { class: "summary" }, a.summary));
  if (a.reasoning) mut.append(el("div", {}, a.reasoning));
  if (isFail) mut.append(el("div", { style: "color:#fcd34d;margin-top:.4rem" }, failNote(a.note, "mutation failed")));
  else if (a.note) mut.append(el("div", { style: "color:#fcd34d;margin-top:.4rem" }, failNote(a.note, a.note)));
  if (!a.summary && !a.reasoning && !a.note) mut.append(el("div", { class: "dim" }, a.round === 0 ? "seed genome (no mutation)" : "(no summary)"));
  root.append(mut);
  // A failed round: show its transcript inline (loaded from disk), not a pointer to a file you can't open.
  if (isFail) {
    const pre = el("pre", { class: "log" }, "loading transcript…");
    root.append(el("div", { class: "ra-card", style: "margin-top:.8rem" }, el("h4", {}, "Transcript"), pre));
    api(`/api/mutate-log/${a.round}`)
      .then((d) => { pre.textContent = d?.text || "(no transcript on disk for this round)"; })
      .catch(() => { pre.textContent = "(no transcript on disk for this round)"; });
  }
  if (view.diff) root.append(renderDiff(view.diff));

  // ── Metrics — THIS round's cells only (per model, whiskers + sd). No other rounds here, and no
  // no-skill data: the baseline has its own picker entry; cross-round comparison lives on the
  // Comparison page. With a validation suite, each model gets a second (validation) bar so both
  // suites read side by side in every chart.
  const suiteLabel = view.suiteId ? `${view.suiteId} (${view.split})` : view.split;
  const valLabel = valSuiteId ? `${valSuiteId} (validation)` : "validation";
  const testLabel = testSuiteId ? `${testSuiteId} (test)` : "test";
  const multiSuite = valByModel.length || testByModel.length;
  const metricRows = [];
  for (const bm of byModel) metricRows.push({ label: multiModel || multiSuite ? `${shortModel(bm.model)} · ${view.split}` : view.split, stats: metricStats(bm.eval, pricing), cls: "bar-skill" });
  for (const bm of valByModel) metricRows.push({ label: `${shortModel(bm.model)} · val`, stats: metricStats(bm.eval, pricing), cls: "bar-val" });
  for (const bm of testByModel) metricRows.push({ label: `${shortModel(bm.model)} · test`, stats: metricStats(bm.eval, pricing), cls: "bar-test" });
  const metricSuites = [suiteLabel, ...(valByModel.length ? [valLabel] : []), ...(testByModel.length ? [testLabel] : [])];
  root.append(el("div", { class: "section-head" }, `Metrics — ${metricSuites.join(" vs ")}`));
  if (!metricRows.some((r) => r.stats)) root.append(el("div", { class: "empty" }, byModel.some((bm) => evalState(bm.eval) === "failed") ? `evaluation failed on ${suiteLabel} — no cells scored.` : `no completed cells for this round on ${suiteLabel}.`));
  else {
    root.append(el("div", { class: "ra-legend" },
      el("span", { class: "dim" }, "whisker = min–max · ± = sd, across cells")));
    root.append(el("div", { class: "charts" }, ...COMPARE_METRICS.map((m) => metricsChart(m, metricRows))));
  }

  // ── Per-field scores (one averaged score per eval field). ONE table: top column groups are the
  // datasets (the picked split's suite, then the validation suite when the run gates on one), sub-columns
  // are each model, and every cell carries the round's score with its Δ vs the seed genome inline. ──
  const evalDatasets = [{ label: suiteLabel, byModel }];
  if (valByModel.length) evalDatasets.push({ label: valLabel, byModel: valByModel });
  if (testByModel.length) evalDatasets.push({ label: testLabel, byModel: testByModel });
  root.append(el("div", { class: "section-head" }, "Eval field scores — score · Δ vs seed"));
  root.append(renderTests(evalDatasets));

  // ── Cells (one labelled matrix per model, laid out side by side; a second labelled block for the
  // validation suite's cells when the run gates on one) ──
  const cellsBlock = (models, empty) => {
    if (!models.length) return el("div", { class: "empty" }, empty);
    const cellsRow = el("div", { class: "cells-row" });
    for (const bm of models) {
      const st = evalState(bm.eval);
      const col = el("div", { class: "cells-col" });
      if (models.length > 1) col.append(el("div", { class: "cells-model-h" }, shortModel(bm.model), st === "failed" ? el("span", { class: "fail-tag" }, "eval failed") : null));
      const warn = partialWarn(bm.eval);
      if (warn) col.append(warn);
      col.append(bm.eval ? cellGrid(bm.eval, (evalId, c) => openCellDrawer(ctx, evalId, c)) : el("div", { class: "empty" }, "not evaluated for this model."));
      cellsRow.append(col);
    }
    return cellsRow;
  };
  root.append(el("div", { class: "section-head" }, `Cells (task × replicate) — ${suiteLabel}`));
  root.append(cellsBlock(byModel, `no evaluation for this round on ${suiteLabel}.`));
  if (valByModel.length || (valSuiteId && a.candidate_hash)) {
    root.append(el("div", { class: "section-head" }, `Cells (task × replicate) — ${valLabel}`));
    root.append(cellsBlock(valByModel, `no evaluation for this round on ${valLabel}.`));
  }
  // Test cells only when this genome was actually tested (on-demand) — no empty test section otherwise.
  if (testByModel.length) {
    root.append(el("div", { class: "section-head" }, `Cells (task × replicate) — ${testLabel}`));
    root.append(cellsBlock(testByModel, `no evaluation for this round on ${testLabel}.`));
  }
}

// ── The no-skill baseline's OWN view (round=baseline) — the bare agent, alone. Rendered entirely from
// the run detail's baseline (per-model control scores + the seed train eval rollup carrying the control
// cells), never mixed with any round's data. Train only: holdout never runs control. ──
function buildBaselinePage(root, ctx) {
  const store = ctx.store;
  const run = store.run?.run;
  const b = store.run?.baseline;
  if (!run || !b) { root.append(el("div", { class: "empty" }, "no no-skill baseline for this run — launch with --floor to measure the bare agent.")); return; }
  const pricing = store.cfg?.pricing || null;
  const models = Object.keys(b.byModel).sort();
  const multiModel = models.length > 1;
  const evalHeadline = models
    .map((m) => (multiModel ? `${shortModel(m)} ` : "") + (b.byModel[m].eval != null ? b.byModel[m].eval.toFixed(3) : "–"))
    .join("  ·  ");

  // ── header ──
  root.append(el("div", { class: "ra-header" },
    el("div", { class: "banner" },
      el("div", { class: "banner-info" },
        el("div", {}, el("strong", {}, run.skill_name), "  ·  no-skill baseline  ", el("span", { class: "badge v-baseline" }, "no skill"),
          el("span", { class: "ra-eval-pill", title: `mean eval score of the bare agent's control cells on ${run.suite || "the train suite"}` }, `${run.suite || "train"} eval ${evalHeadline}`)),
        el("div", { class: "sub mono" }, "bare agent — no genome", `  ·  ${run.suite || "—"} · ${multiModel ? "models" : "model"} ${models.map(shortModel).join(", ")}`))),
    el("div", { class: "ra-pickers" },
      makeRoundPicker(ctx, store.run.attempts || [], "baseline", "train"),
      el("div", { class: "dd" }, el("div", { class: "dd-label" }, "split"), el("div", { class: "split-pill" }, `train · ${run.suite || "—"}`)))));

  // ── Score (per model — same grid as the baseline drawer) ──
  root.append(el("div", { class: "section-head" }, "Score"));
  const grid = el("div", { class: "score-grid bl" },
    el("span", { class: "h" }, ""), el("span", { class: "h" }, "eval"), el("span", { class: "h" }, "comp"),
    el("span", { class: "h" }, "steps"), el("span", { class: "h" }, "cells"));
  for (const m of models) {
    const v = b.byModel[m];
    grid.append(el("span", {}, shortModel(m)),
      el("span", { class: "mono" }, f4(v.eval)), el("span", { class: "mono" }, f4(v.composite)),
      el("span", { class: "mono" }, v.steps != null ? f2(v.steps) : "—"), el("span", { class: "mono" }, String(v.n ?? "—")));
  }
  root.append(el("div", { class: "ra-card", style: "max-width:560px" },
    el("h4", {}, `The bare agent (no skill) on ${run.suite || "the train suite"} — the floor every round should clear (report only)`), grid));

  // ── Metrics (control cells only) ──
  const metricRows = models.map((m) => ({ label: multiModel ? shortModel(m) : "no skill", stats: metricStats(b.byModel[m].rollup, pricing, "control"), cls: "bar-noskill" }));
  root.append(el("div", { class: "section-head" }, `Metrics — no-skill baseline on ${run.suite ? `${run.suite} (train)` : "train"}`));
  if (!metricRows.some((r) => r.stats)) root.append(el("div", { class: "empty" }, "no completed control cells."));
  else {
    root.append(el("div", { class: "ra-legend" },
      el("span", { class: "dim" }, "whisker = min–max · ± = sd, across cells")));
    root.append(el("div", { class: "charts" }, ...COMPARE_METRICS.map((m) => metricsChart(m, metricRows))));
  }

  // ── Cells (control matrix per model) ──
  root.append(el("div", { class: "section-head" }, "Cells (task × replicate — control)"));
  const cellsRow = el("div", { class: "cells-row" });
  for (const m of models) {
    const rollup = b.byModel[m]?.rollup;
    const col = el("div", { class: "cells-col" });
    if (multiModel) col.append(el("div", { class: "cells-model-h" }, shortModel(m)));
    const warn = partialWarn(rollup, { condition: "control" });
    if (warn) col.append(warn);
    col.append(rollup
      ? cellGrid(rollup, (evalId, c) => openCellDrawer(ctx, evalId, c), { condition: "control" })
      : el("div", { class: "empty" }, "no control cells for this model."));
    cellsRow.append(col);
  }
  root.append(cellsRow);
}

// Mean per-cell eval score over an eval rollup's completed skill cells — the headline number for a split.
function headlineEval(rollup) {
  if (!rollup) return null;
  const cells = rollup.cells.filter((c) => c.condition === "skill" && c.status === "complete" && c.total > 0);
  return cells.length ? cells.reduce((s, c) => s + c.score_sum / c.total, 0) / cells.length : null;
}

// A model's eval state on this split: 'ok' (≥1 scored skill cell), 'failed' (the eval SETTLED with every
// skill cell errored — nothing scored), 'running' (still evaluating, nothing scored YET — every fresh eval
// starts here, so it must not read as failed), or 'none' (no eval rollup at all). Drives the "eval failed"
// markers so a model whose holdout errored shows as an empty column + tag instead of silently disappearing.
function evalState(rollup) {
  if (!rollup || !rollup.cells) return "none";
  const skill = rollup.cells.filter((c) => c.condition === "skill");
  if (!skill.length) return "none";
  if (skill.some((c) => c.status === "complete" && c.total > 0)) return "ok";
  return rollup.status === "running" ? "running" : "failed";
}

// per-metric stats over an eval rollup's completed cells of one condition (skill default; "control"
// pulls the no-skill floor cells that ride inside the seed's train eval)
function metricStats(rollup, pricing, condition = "skill") {
  if (!rollup) return null;
  const cells = rollup.cells.filter((c) => c.condition === condition && c.status === "complete" && c.total > 0).map((c) => ({ ...c, model: rollup.model }));
  if (!cells.length) return null;
  return {
    eval: computeStats(cells.map((c) => c.score_sum / c.total)),
    cost: computeStats(cells.map((c) => rowCost(c, pricing))),
    steps: computeStats(cells.map((c) => c.steps)),
  };
}

// One chart-box per metric. `rows` is a flat list of { label, stats, cls } — one bar each — so a chart
// can mix suites (train + validation per model) or conditions (no-skill) on one shared scale.
function metricsChart(metric, rows) {
  const all = rows.map((r) => r.stats?.[metric.key]).filter(Boolean);
  const scaleMax = Math.max(1e-9, ...all.flatMap((st) => [st.max || 0, st.mean || 0])) || 1;
  const box = el("div", { class: "chart-box" }, el("div", { class: "chart-title" }, metric.label));
  const grp = el("div", { class: "bar-group" });
  for (const r of rows) grp.append(barRow(r.label, r.stats?.[metric.key], r.cls, scaleMax, metric.fmt));
  box.append(grp);
  return box;
}
function barRow(label, st, cls, scaleMax, fmt) {
  const mean = st?.mean ?? 0;
  const w = Math.max(2, (mean / scaleMax) * 100);
  const lo = st && st.n > 1 ? (st.min / scaleMax) * 100 : null;
  const hi = st && st.n > 1 ? (st.max / scaleMax) * 100 : null;
  const whisker = lo != null && hi != null && hi - lo > 0.5 ? el("div", { class: "bar-whisker", style: `left:${lo.toFixed(1)}%;width:${(hi - lo).toFixed(1)}%` }) : null;
  const spread = st && st.n > 1 && st.sd > 0 ? el("span", { class: "spread" }, ` ±${fmt(st.sd)}`) : null;
  return el("div", { class: "bar-row" },
    el("div", { class: "bar-rl" }, label),
    el("div", { class: "bar-track" }, el("div", { class: `bar ${cls}`, style: `width:${w.toFixed(1)}%` }), whisker),
    el("span", { class: "bar-val" }, st ? fmt(st.mean) : "–", spread));
}

// One combined table across every dataset. `datasets` is [{ label, byModel }] — the picked split's suite,
// then the validation suite when the run gates on one. Top header groups by DATASET (colspan = its models);
// each model is ONE sub-column whose every cell carries the round's score AND its Δ vs the seed genome inline.
function renderTests(datasets) {
  const groups = datasets.filter((d) => d.byModel.length);
  if (!groups.length || groups.every((d) => d.byModel.every((bm) => !bm.tests.length && !bm.baselineTests.length)))
    return el("div", { class: "empty" }, "no eval-field results for this round/split.");
  // union of EVAL FIELD names (e.g. row_precision / row_recall) across every dataset & model, each an
  // averaged score across every task & replicate. The mean row is the eval score.
  const seen = new Set(); const names = [];
  for (const d of groups) for (const bm of d.byModel) for (const t of [...bm.tests, ...bm.baselineTests]) if (!seen.has(t.name)) { seen.add(t.name); names.push(t.name); }
  names.sort((a, b) => a.localeCompare(b));
  // flat column list — one per (dataset, model) — driving header row 2, the body cells and the mean row.
  const cols = [];
  for (const d of groups) for (const bm of d.byModel) cols.push({ bm, candMap: new Map(bm.tests.map((t) => [t.name, t.mean])), baseMap: new Map(bm.baselineTests.map((t) => [t.name, t.mean])) });
  const col = (v) => (v == null ? "var(--dim)" : v >= 0.8 ? "var(--pass)" : v >= 0.5 ? "var(--control)" : "var(--fail)");
  const num = (v) => (v == null ? "–" : Number.isInteger(v) ? String(v) : v.toFixed(3));
  // score (banded colour) with the Δ-vs-seed appended in pass/fail colour, both inside the one model column.
  const cell = (c, d) => el("td", { class: "score-cell" },
    el("span", { style: `color:${col(c)}` }, num(c)),
    d == null ? null : el("span", { class: `delta-inline ${d > 0 ? "delta-pos" : d < 0 ? "delta-neg" : ""}` }, `${d >= 0 ? "+" : ""}${d.toFixed(3)}`));

  const table = el("table", { class: "ra-table pertest" });
  const h1 = el("tr", {}, el("th", { class: "rowhead group", rowspan: "2" }, "eval field"));
  for (const d of groups) h1.append(el("th", { class: "group", colspan: String(d.byModel.length) }, d.label));
  table.append(h1);
  const h2 = el("tr", { class: "condrow" });
  for (const d of groups) for (const bm of d.byModel) h2.append(el("th", { title: "score · Δ vs the seed genome on this suite" }, shortModel(bm.model), evalState(bm.eval) === "failed" ? el("span", { class: "fail-tag" }, "eval failed") : null));
  table.append(h2);
  for (const name of names) {
    const tr = el("tr", {}, el("td", { class: "rowhead", title: name }, name));
    for (const cc of cols) {
      const c = cc.candMap.get(name) ?? null, b = cc.baseMap.get(name) ?? null, d = c != null && b != null ? c - b : null;
      tr.append(cell(c, d));
    }
    table.append(tr);
  }
  const tot = el("tr", { class: "totals" }, el("td", { class: "rowhead" }, "mean"));
  for (const cc of cols) {
    const cM = mean(cc.bm.tests.map((t) => t.mean)), bM = mean(cc.bm.baselineTests.map((t) => t.mean)), d = cM != null && bM != null ? cM - bM : null;
    tot.append(cell(cM, d));
  }
  table.append(tot);
  return table;
}
function mean(a) { const f = a.filter((x) => x != null && Number.isFinite(x)); return f.length ? f.reduce((x, y) => x + y, 0) / f.length : null; }

function renderDiff(diff) {
  const wrap = el("div", { class: "diff-wrap" });
  wrap.append(el("div", { class: "diff-head" }, diff.parent ? el("span", {}, "diff vs parent ", el("code", {}, diff.parent.slice(0, 12))) : el("span", {}, "seed genome — no parent")));
  if (!diff.changes.length) { wrap.append(el("div", { class: "dim", style: "padding:.5rem 0" }, "no file changes")); return wrap; }
  for (const ch of diff.changes) {
    const file = el("div", { class: "diff-file" });
    file.append(el("div", { class: "diff-file-h" }, el("span", { class: `diff-badge ${ch.status}` }, ch.status), el("span", { class: "mono" }, ch.path)));
    if (ch.ops) {
      const body = el("div", { class: "diff-body" });
      for (const o of ch.ops) {
        const cls = o.t === "+" ? "add" : o.t === "-" ? "del" : o.t === "~" ? "meta" : "ctx";
        body.append(el("div", { class: `diff-line ${cls}` }, (o.t === " " ? "  " : o.t + " ") + o.s));
      }
      file.append(body);
    } else if (!ch.isText) file.append(el("div", { class: "dim", style: "padding:.4rem .6rem" }, `binary/non-text file ${ch.status}`));
    wrap.append(file);
  }
  return wrap;
}
