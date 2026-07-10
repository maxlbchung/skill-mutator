// Comparison — the cross-round metric scatter for ONE run, in the History-style chart layout: the big
// plot fills the page, and every setting lives in the collapsible popup panel on the right. Pick any set
// of rounds from the rounds dropdown (plus the standalone no-skill baseline when the run measured it —
// train only); one point per completed cell of every selected round, coloured by round. The rounds
// dropdown IS the legend: each option carries its round's marker swatch, and the selection alone decides
// what is plotted (the scatter's own show/hide legend card is disabled as redundant). The scatter's
// remaining controls (axes, model filter, clusters, zoom) render as side-cards below the data card. Data
// comes from /api/history filtered to the selected run — one fetch already holds every round's cells.

import { $, el, api, esc, rowCost, shortModel, dispRound } from "../lib/util.js";
import { dropdown, segToggle, colorAt, shapeAt, markerShape, modelStyle } from "../lib/charts.js";
import { renderScatter } from "../lib/scatter.js";

export const live = false;

const METRICS = [
  { key: "score", cat: "eval", label: "eval score (%)", fmt: (v) => v.toFixed(0) + "%" },
  // Per-cell composite under the run's own value function (server-computed: formula + seed refs).
  { key: "composite", cat: "eval", label: "composite", fmt: (v) => v.toFixed(3) },
  { key: "cost", cat: "effort", label: "cost ($)", fmt: (v) => "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3)) },
  { key: "steps", cat: "effort", label: "steps" },
  { key: "total_tokens", cat: "tokens", label: "total tokens" },
  { key: "output", cat: "tokens", label: "output" },
  { key: "input", cat: "tokens", label: "input" },
  { key: "cache_read", cat: "tokens", label: "cache read" },
];
const BASELINE_KEY = "baseline";
const BASELINE_COLOR = "#94a3b8";

let curRunId = null;
let sidebarCollapsed = false;
// sel: the picked keys (String(round) per round + "baseline") — null means "everything available".
const state = { sel: null, split: null };

export async function render(root, ctx) {
  const { store } = ctx;
  root.innerHTML = "";
  if (!store.runId) { root.append(el("div", { class: "empty" }, "no run selected — pick a skill and run above.")); return; }
  let data;
  try { data = await api(`/api/history/${encodeURIComponent(store.skill)}`); }
  catch (e) { root.append(el("div", { class: "empty" }, `could not load run data: ${e?.message || e}`)); return; }
  const rows = (data.rows || []).filter((r) => r.run_id === store.runId);
  const control = (data.control || []).filter((c) => c.run_id === store.runId);
  if (!rows.length && !control.length) { root.append(el("div", { class: "empty" }, "no completed evaluations yet for this run.")); return; }

  if (curRunId !== store.runId) { curRunId = store.runId; state.sel = null; state.split = null; }
  // Three-way split filter: train / validation (the gate suite, per-round) / test (on-demand test
  // runs) — only splits with data are offered; the no-skill baseline exists on train only.
  const splits = ["train", "val", "test"].filter((sp) => rows.some((r) => r.split === sp) || (sp === "train" && control.length));
  if (!splits.includes(state.split)) state.split = splits[0];

  root.innerHTML = `
    <div class="chart-layout">
      <div class="chart-main">
        <div class="chart-header"><div class="chart-caption" id="cmp-caption"></div></div>
        <div id="cmp-graph"></div>
      </div>
      <div class="chart-side-wrap">
        <button class="side-toggle" id="cmp-side-toggle" type="button">▶</button>
        <aside class="chart-side" id="cmp-side">
          <div class="side-card"><div class="side-card-h">data</div><div id="cmp-data"></div></div>
          <div class="side-cards" id="cmp-scatter-side"></div>
        </aside>
      </div>
    </div>`;

  buildDataCard(ctx, rows, control, splits);
  drawAll(ctx, rows, control);

  const sideEl = $("#cmp-side"), sideToggle = $("#cmp-side-toggle");
  const applyCollapse = () => { sideEl.classList.toggle("collapsed", sidebarCollapsed); sideToggle.textContent = sidebarCollapsed ? "◀" : "▶"; };
  sideToggle.onclick = (e) => { e.stopPropagation(); sidebarCollapsed = !sidebarCollapsed; applyCollapse(); };
  applyCollapse();
}

// Every pickable key on the CURRENT split: one per round with completed cells, plus the no-skill
// baseline (control cells only exist on train).
function availableKeys(rows, control) {
  const rounds = [...new Set(rows.filter((r) => r.split === state.split).map((r) => r.round))].sort((a, b) => a - b);
  const keys = rounds.map(String);
  if (state.split === "train" && control.length) keys.unshift(BASELINE_KEY);
  return keys;
}
const isOn = (k) => (state.sel ? state.sel.has(k) : true);

// A key's plot group label, and its stable marker identity — indexed into the FULL available key list
// (not the current selection), so a round keeps its colour/shape while others are toggled. Baseline is
// always gray. The dropdown swatches and the scatter derive from the SAME order, so they always match.
const labelOf = (k) => (k === BASELINE_KEY ? BASELINE_KEY : `round ${dispRound(Number(k))}`);
function keyStyle(keys, k) {
  const i = Math.max(0, keys.indexOf(k));
  return { color: k === BASELINE_KEY ? BASELINE_COLOR : colorAt(i), shape: shapeAt(i) };
}
const swatch = (st) => `<svg class="dd-sw" width="14" height="14" viewBox="0 0 14 14">${markerShape(st.shape, 7, 7, 4.2, `fill="${st.color}"`)}</svg>`;

// The data card: WHAT is plotted — the rounds multi-select + the split toggle. The scatter's own
// controls (axes / models / clusters / zoom) are rebuilt by renderScatter into #cmp-scatter-side.
function buildDataCard(ctx, rows, control, splits) {
  const host = $("#cmp-data");
  host.innerHTML = "";
  const attemptBy = new Map((ctx.store.run?.attempts || []).map((a) => [a.round, a]));
  const keys = availableKeys(rows, control);
  const label = (k) => {
    if (k === BASELINE_KEY) return "baseline · no skill";
    const r = Number(k), a = attemptBy.get(r);
    return `round ${dispRound(r)}${r === 0 ? " (seed)" : ""}${a?.accepted === true ? " · kept" : a?.accepted === false ? " · reject" : ""}`;
  };
  host.append(dropdown({
    label: "rounds", multi: true,
    // each option carries its round's marker swatch — the dropdown doubles as the plot legend
    groupsDefs: [{ items: keys.map((k) => ({ key: k, label: label(k), html: `${swatch(keyStyle(keys, k))}${esc(label(k))}` })) }],
    isOn,
    pick: (k) => {
      if (!state.sel) state.sel = new Set(keys); // materialize "everything" before the first toggle
      state.sel.has(k) ? state.sel.delete(k) : state.sel.add(k);
      if (!keys.some((x) => state.sel.has(x))) state.sel.add(k); // never plot nothing
    },
    summarize: () => { const n = keys.filter(isOn).length; return n === keys.length ? "all rounds" : `${n}/${keys.length} rounds`; },
    onChange: () => drawAll(ctx, rows, control),
  }));
  if (splits.length > 1) host.append(segToggle({
    label: "split", options: splits.map((s) => ({ key: s, label: s === "train" ? "train (suite)" : s === "val" ? "validation" : "test" })),
    current: () => state.split, pick: (k) => { state.split = k; },
    onChange: () => { buildDataCard(ctx, rows, control, splits); drawAll(ctx, rows, control); }, // available rounds differ per split
  }));
}

function drawAll(ctx, rows, control) {
  const graph = $("#cmp-graph"), side = $("#cmp-scatter-side"), caption = $("#cmp-caption");
  if (!graph) return;
  const pricing = ctx.store.cfg?.pricing || null;
  const keys = availableKeys(rows, control);
  const selRounds = keys.filter((k) => k !== BASELINE_KEY && isOn(k)).map(Number);
  const withBaseline = keys.includes(BASELINE_KEY) && isOn(BASELINE_KEY);

  const points = rows
    .filter((r) => r.split === state.split && selRounds.includes(r.round))
    .map((r) => cellPoint(r, `round ${dispRound(r.round)}`, `${state.split} · ${r.task}`, pricing));
  if (withBaseline) points.push(...control.map((c) => cellPoint(c, BASELINE_KEY, `no skill · ${c.task}`, pricing)));
  if (!points.length) { graph.innerHTML = `<div class="empty">no completed cells for this selection.</div>`; side.innerHTML = ""; caption.textContent = ""; return; }

  // Groups (colour / shape) are the ROUNDS; models are the series filter. groupOrder spans EVERY
  // available key — not just the selected ones — so marker identities stay stable across selections and
  // match the dropdown swatches. The show/hide legend card is off: the rounds dropdown already does that.
  const groupOrder = keys.map(labelOf);
  const groupColors = Object.fromEntries(keys.map((k) => [labelOf(k), keyStyle(keys, k).color]));
  const models = [...new Set(points.map((p) => p.series))].sort();
  renderScatter({ graph, side, caption }, {
    points, metrics: METRICS, groupOrder, groupLabel: "round", seriesLabel: "model", groupLegend: false,
    seriesDefs: models.map((m, i) => ({ key: m, label: shortModel(m), color: modelStyle(m, i).color })),
    groupColors,
    initial: { x: "cost", y: "score" },
  });
}

function cellPoint(c, group, sub, pricing) {
  return {
    group, series: c.model,
    label: `${c.task} · rep ${c.replicate} · ${shortModel(c.model)}`, sub,
    vals: {
      score: c.total ? (c.score_sum / c.total) * 100 : null,
      composite: c.composite ?? null,
      cost: rowCost(c, pricing), steps: c.steps,
      total_tokens: (c.input_tokens || 0) + (c.cache_creation_tokens || 0) + (c.cache_read_tokens || 0) + (c.output_tokens || 0),
      output: c.output_tokens, input: c.input_tokens, cache_read: c.cache_read_tokens,
    },
  };
}
