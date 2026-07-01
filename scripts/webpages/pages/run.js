// Round Analysis — the detail view for ONE round of a run, on a chosen split (train / holdout), modelled
// on skill-eval's Report page and able to show MULTIPLE models. The server returns byModel[] (every
// model that produced a complete eval of the candidate genome on the split); the page renders the
// comparison bars and per-test grid as one column group per model, a labelled cell matrix per model,
// and a scatter grouped by model (when >1) or by task. Top to bottom: Score & verdict · Mutation
// (summary + reasoning + diff) · Comparison (round vs seed, whiskers + sd) · Per-test · Cells · Scatter.

import { el, api, fmtUsd, rowCost, shortModel, dispRound } from "../lib/util.js";
import { dropdown, segToggle, computeStats } from "../lib/charts.js";
import { verdict, scoreGrid, cellGrid, openCellDrawer, failNote } from "../lib/components.js";
import { renderScatter } from "../lib/scatter.js";

export const live = false;

const SCATTER_METRICS = [
  { key: "score", cat: "eval", label: "eval score (%)", fmt: (v) => v.toFixed(0) + "%" },
  { key: "cost", cat: "effort", label: "cost ($)", fmt: (v) => "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3)) },
  { key: "steps", cat: "effort", label: "steps" },
  { key: "total_tokens", cat: "tokens", label: "total tokens" },
  { key: "output", cat: "tokens", label: "output" },
  { key: "input", cat: "tokens", label: "input" },
  { key: "cache_read", cat: "tokens", label: "cache read" },
];
const COMPARE_METRICS = [
  { key: "eval", label: "Eval score", fmt: (v) => v.toFixed(3) },
  { key: "cost", label: "Cost (weighted tokens)", fmt: (v) => fmtUsd(v) },
  { key: "steps", label: "Steps (tool calls)", fmt: (v) => v.toFixed(1) },
];

function resolveRound(store, params) {
  if (params.round != null && params.round !== "") return Number(params.round);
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
  let view;
  try { view = await api(`/api/round/${store.runId}/${round}?split=${encodeURIComponent(params.split || "")}`); }
  catch (e) { root.append(el("div", { class: "empty" }, `could not load round ${round}: ${e?.message || e}`)); return; }
  buildPage(root, ctx, view);
}

function buildPage(root, ctx, view) {
  const a = view.attempt;
  const v = verdict(a);
  const pricing = ctx.store.cfg?.pricing || null;
  const byModel = view.byModel || [];
  const multiModel = byModel.length > 1;
  const modelsLabel = byModel.length ? byModel.map((b) => shortModel(b.model)).join(", ") : shortModel(view.run.model);

  // Headline eval score for the CURRENT split — surfaced in the banner so flipping train↔test visibly
  // moves a number up top. The verdict, Δ-gate and diff below are train-only and never change with the
  // split, so without this the toggle re-renders to a near-identical above-the-fold view and looks inert.
  const splitEvals = byModel.map((bm) => ({ model: bm.model, score: headlineEval(bm.eval), state: evalState(bm.eval) }));
  const evalHeadline = splitEvals.length
    ? splitEvals.map((s) => (multiModel ? `${shortModel(s.model)} ` : "") + (s.state === "ok" ? s.score.toFixed(3) : s.state === "failed" ? "failed" : "–")).join("  ·  ")
    : "–";

  // ── header ──
  const roundOpts = view.rounds.map((r) => ({
    key: String(r.round),
    label: `round ${dispRound(r.round)}${r.round === 0 ? " (seed)" : ""}${r.candidate_hash ? "" : " · no genome"}${r.accepted === true ? " · kept" : r.accepted === false ? " · reject" : ""}`,
  }));
  const roundPicker = dropdown({
    label: "round", multi: false, groupsDefs: [{ items: roundOpts }],
    isOn: (k) => Number(k) === a.round, pick: (k) => ctx.go("run", { run: ctx.store.runId, round: k, split: view.split }),
    summarize: () => `round ${dispRound(a.round)}`, onChange: () => {},
  });
  const splitPicker = view.splits.length > 1
    ? segToggle({ label: "split", options: view.splits.map((s) => ({ key: s, label: s === "train" ? "train (suite)" : "test (holdout)" })), current: () => view.split, pick: (k) => ctx.go("run", { run: ctx.store.runId, round: a.round, split: k }), onChange: () => {} })
    : el("div", { class: "dd" }, el("div", { class: "dd-label" }, "split"), el("div", { class: "split-pill" }, view.split));

  root.append(el("div", { class: "ra-header" },
    el("div", { class: `banner ${v.cls === "reject" ? "failed" : ""}` },
      el("div", { class: "banner-info" },
        el("div", {}, el("strong", {}, view.run.skill_name), `  ·  round ${dispRound(a.round)}${a.round === 0 ? " (seed)" : ""}  `, el("span", { class: `badge ${v.vcls}` }, v.label),
          el("span", { class: "ra-eval-pill", title: `mean eval score on the ${view.split === "train" ? "train suite" : "held-out test"} split — use the “split” toggle to compare` }, `${view.split} eval ${evalHeadline}`)),
        el("div", { class: "sub mono" }, a.candidate_hash ? a.candidate_hash.slice(0, 28) : "(no genome)", `  ·  ${view.suiteId || "—"} · ${multiModel ? "models" : "model"} ${modelsLabel}`))),
    el("div", { class: "ra-pickers" }, roundPicker, splitPicker)));

  // ── Score & verdict (top) ──
  root.append(el("div", { class: "section-head" }, "Score & verdict"));
  if (a.composite != null) root.append(el("div", { class: "ra-card", style: "max-width:560px" }, el("h4", {}, "Δ vs incumbent — the KEEP / REJECT gate"), scoreGrid(a)));
  else root.append(el("div", { class: "empty" }, a.round === 0 ? "seed genome (round 1) — the starting point, no verdict." : "round not scored (mutation/critic failed before evaluation)."));

  // ── Mutation ──
  root.append(el("div", { class: "section-head" }, "Mutation"));
  const isFail = (a.note || "").startsWith("mutate failed") || (a.note || "").startsWith("broken reference");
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

  // ── Comparison (round vs seed baseline; whiskers + sd; one group per model) ──
  const statsByModel = byModel.map((bm) => ({ model: bm.model, cand: metricStats(bm.eval, pricing), seed: metricStats(bm.baselineEval, pricing) }));
  root.append(el("div", { class: "section-head" }, `Comparison — round ${dispRound(a.round)} vs seed (${view.split})`));
  if (!statsByModel.some((s) => s.cand)) root.append(el("div", { class: "empty" }, byModel.some((bm) => evalState(bm.eval) === "failed") ? "evaluation failed on this split — no cells scored." : "no completed cells for this round/split."));
  else {
    root.append(el("div", { class: "ra-legend" },
      el("span", {}, el("i", { class: "lg-dot", style: "background:var(--skill)" }), `round ${dispRound(a.round)}`),
      el("span", {}, el("i", { class: "lg-dot", style: "background:var(--control)" }), "seed"),
      el("span", { class: "dim" }, "whisker = min–max · ± = sd, across cells")));
    root.append(el("div", { class: "charts" }, ...COMPARE_METRICS.map((m) => comparisonChart(m, statsByModel, multiModel))));
  }

  // ── Per-field scores (one averaged score per eval field; model column groups: round / seed / Δ) ──
  root.append(el("div", { class: "section-head" }, "Eval field scores"));
  root.append(renderTests(byModel));

  // ── Cells (one labelled matrix per model, laid out side by side) ──
  root.append(el("div", { class: "section-head" }, "Cells (task × replicate)"));
  if (!byModel.length) root.append(el("div", { class: "empty" }, "no evaluation for this round/split."));
  else {
    const cellsRow = el("div", { class: "cells-row" });
    for (const bm of byModel) {
      const st = evalState(bm.eval);
      const col = el("div", { class: "cells-col" });
      if (multiModel) col.append(el("div", { class: "cells-model-h" }, shortModel(bm.model), st === "failed" ? el("span", { class: "fail-tag" }, "eval failed") : null));
      col.append(bm.eval ? cellGrid(bm.eval, (evalId, c) => openCellDrawer(ctx, evalId, c)) : el("div", { class: "empty" }, "not evaluated for this model."));
      cellsRow.append(col);
    }
    root.append(cellsRow);
  }

  // ── Scatter (round + seed cells, coloured by model — mirrors skill-eval's model-keyed scatter) ──
  root.append(el("div", { class: "section-head" }, "Metric scatter (one point per cell — round vs seed, coloured by model)"));
  const scatterHost = el("div", {});
  root.append(scatterHost);
  const points = [];
  for (const bm of byModel) {
    points.push(...cellPoints(bm.eval, "round", pricing, shortModel(bm.model)));
    points.push(...cellPoints(bm.baselineEval, "seed", pricing, shortModel(bm.model)));
  }
  if (points.length) {
    // Groups (the legend / colour / show-hide toggles) are MODELS, like skill-eval — all equal, sorted alphabetically.
    const groupOrder = [...new Set(byModel.map((bm) => shortModel(bm.model)))];
    renderScatter(scatterHost, {
      points, metrics: SCATTER_METRICS, groupOrder, groupLabel: "model",
      seriesDefs: [{ key: "round", label: "round", color: "#22c55e" }, { key: "seed", label: "seed", color: "#f59e0b" }],
      initial: { x: "cost", y: "score" },
    });
  } else scatterHost.append(el("div", { class: "empty" }, "no cells to plot."));
}

// Mean per-cell eval score over an eval rollup's completed skill cells — the headline number for a split.
function headlineEval(rollup) {
  if (!rollup) return null;
  const cells = rollup.cells.filter((c) => c.condition === "skill" && c.status === "complete" && c.total > 0);
  return cells.length ? cells.reduce((s, c) => s + c.score_sum / c.total, 0) / cells.length : null;
}

// A model's eval state on this split: 'ok' (≥1 scored skill cell), 'failed' (skill cells ran but every one
// errored — nothing scored), or 'none' (no eval rollup at all). Drives the "eval failed" markers so a model
// whose holdout errored shows as an empty column + tag instead of silently disappearing.
function evalState(rollup) {
  if (!rollup || !rollup.cells) return "none";
  const skill = rollup.cells.filter((c) => c.condition === "skill");
  if (!skill.length) return "none";
  return skill.some((c) => c.status === "complete" && c.total > 0) ? "ok" : "failed";
}

// per-metric stats over an eval rollup's completed skill cells
function metricStats(rollup, pricing) {
  if (!rollup) return null;
  const cells = rollup.cells.filter((c) => c.condition === "skill" && c.status === "complete" && c.total > 0).map((c) => ({ ...c, model: rollup.model }));
  if (!cells.length) return null;
  return {
    eval: computeStats(cells.map((c) => c.score_sum / c.total)),
    cost: computeStats(cells.map((c) => rowCost(c, pricing))),
    steps: computeStats(cells.map((c) => c.steps)),
  };
}

function comparisonChart(metric, statsByModel, multiModel) {
  const all = statsByModel.flatMap((s) => [s.cand?.[metric.key], s.seed?.[metric.key]]).filter(Boolean);
  const scaleMax = Math.max(1e-9, ...all.flatMap((st) => [st.max || 0, st.mean || 0])) || 1;
  const box = el("div", { class: "chart-box" }, el("div", { class: "chart-title" }, metric.label));
  for (const s of statsByModel) {
    const grp = el("div", { class: "bar-group" });
    if (multiModel) grp.append(el("div", { class: "bar-model-label" }, shortModel(s.model)));
    grp.append(barRow("round", s.cand?.[metric.key], "bar-skill", scaleMax, metric.fmt), barRow("seed", s.seed?.[metric.key], "bar-control", scaleMax, metric.fmt));
    const cM = s.cand?.[metric.key]?.mean, sM = s.seed?.[metric.key]?.mean;
    const delta = cM != null && sM != null ? cM - sM : null;
    if (delta != null) grp.append(el("div", { class: "bar-delta" }, `Δ ${(delta >= 0 ? "+" : "") + metric.fmt(delta)} vs seed`));
    box.append(grp);
  }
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

function cellPoints(rollup, seriesKey, pricing, modelLabel) {
  if (!rollup) return [];
  return rollup.cells.filter((c) => c.condition === "skill").map((c) => {
    const cc = { ...c, model: rollup.model };
    return {
      group: modelLabel, series: seriesKey, // colour/legend by MODEL (skill-eval parity)
      label: `${c.task} · rep ${c.replicate} · ${modelLabel}`, sub: `${seriesKey} · ${c.task}`,
      vals: {
        score: c.total ? (c.score_sum / c.total) * 100 : null,
        cost: rowCost(cc, pricing), steps: c.steps,
        total_tokens: (c.input_tokens || 0) + (c.cache_creation_tokens || 0) + (c.cache_read_tokens || 0) + (c.output_tokens || 0),
        output: c.output_tokens, input: c.input_tokens, cache_read: c.cache_read_tokens,
      },
    };
  });
}

function renderTests(byModel) {
  if (!byModel.length || byModel.every((bm) => !bm.tests.length && !bm.baselineTests.length)) return el("div", { class: "empty" }, "no eval-field results for this round/split.");
  // One row per EVAL FIELD (test name, e.g. row_precision / row_recall), each an averaged score across
  // every task & replicate; columns = per model (round / seed / Δ). The mean row is the eval score.
  const seen = new Set(); const names = [];
  for (const bm of byModel) for (const t of [...bm.tests, ...bm.baselineTests]) if (!seen.has(t.name)) { seen.add(t.name); names.push(t.name); }
  names.sort((a, b) => a.localeCompare(b));
  const candMaps = byModel.map((bm) => new Map(bm.tests.map((t) => [t.name, t.mean])));
  const baseMaps = byModel.map((bm) => new Map(bm.baselineTests.map((t) => [t.name, t.mean])));
  const col = (v) => (v == null ? "var(--dim)" : v >= 0.8 ? "var(--pass)" : v >= 0.5 ? "var(--control)" : "var(--fail)");
  const num = (v) => (v == null ? "–" : Number.isInteger(v) ? String(v) : v.toFixed(3));
  const dcell = (d) => el("td", { class: `score-cell ${d > 0 ? "delta-pos" : d < 0 ? "delta-neg" : ""}` }, d == null ? "–" : (d >= 0 ? "+" : "") + d.toFixed(3));

  const table = el("table", { class: "ra-table pertest" });
  const h1 = el("tr", {}, el("th", { class: "rowhead group", rowspan: "2" }, "eval field"));
  for (const bm of byModel) h1.append(el("th", { class: "group", colspan: "2" }, shortModel(bm.model), evalState(bm.eval) === "failed" ? el("span", { class: "fail-tag" }, "eval failed") : null));
  table.append(h1);
  const h2 = el("tr", { class: "condrow" });
  for (const _ of byModel) h2.append(el("th", {}, "round"), el("th", {}, "Δ"));
  table.append(h2);
  for (const name of names) {
    const tr = el("tr", {}, el("td", { class: "rowhead", title: name }, name));
    byModel.forEach((bm, i) => {
      const c = candMaps[i].get(name) ?? null, b = baseMaps[i].get(name) ?? null, d = c != null && b != null ? c - b : null;
      tr.append(el("td", { class: "score-cell", style: `color:${col(c)}` }, num(c)), dcell(d));
    });
    table.append(tr);
  }
  const tot = el("tr", { class: "totals" }, el("td", { class: "rowhead" }, "mean"));
  byModel.forEach((bm) => {
    const cM = mean(bm.tests.map((t) => t.mean)), bM = mean(bm.baselineTests.map((t) => t.mean)), d = cM != null && bM != null ? cM - bM : null;
    tot.append(el("td", { class: "score-cell" }, num(cM)), dcell(d));
  });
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
