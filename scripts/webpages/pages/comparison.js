// Comparison — the cross-round metric scatter for ONE run, in the History-style chart layout: the big
// plot fills the page, and every setting lives in the collapsible popup panel on the right. The rounds
// dropdown is primary: pick any set of rounds (plus the standalone no-skill baseline when the run
// measured it — train only), and that pick drives which splits the split dropdown offers — only splits
// that actually ran a picked round are selectable. Pick any set of those splits (train / validation /
// test); one point per completed cell. With a single split selected, points are coloured by round and
// the rounds dropdown IS the legend (each option carries its round's marker swatch; the scatter's own
// show/hide legend is disabled as redundant). With several splits selected, each split·round pair
// becomes its own group — still coloured by round, with splits separated by marker shape. The scatter's
// remaining controls (axes, model filter, clusters, zoom) render as side-cards below the data card. Data
// comes from /api/history filtered to the selected run — one fetch already holds every round's cells.

import { $, el, api, esc, rowCost, shortModel, dispRound } from "../lib/util.js";
import { dropdown, colorAt, shapeAt, markerShape, modelStyle } from "../lib/charts.js";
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
const SPLIT_ORDER = ["train", "val", "test"];
const splitLabel = (s) => (s === "train" ? "train (suite)" : s === "val" ? "validation" : s === "test" ? "test" : s);
const splitShort = (s) => (s === "val" ? "val" : s);

let curRunId = null;
let sidebarCollapsed = false;
// sel: the picked round keys (String(round) per round + "baseline") — null means "everything available".
// splits: a Set of the selected splits (train / val / test) — multi-select, never empty.
const state = { sel: null, splits: null };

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

  if (curRunId !== store.runId) { curRunId = store.runId; state.sel = null; state.splits = null; }
  // Three-way split filter: train / validation (the gate suite, per-round) / test (on-demand test
  // runs). The rounds picker is primary; the split picker is multi-select but only offers splits that
  // ran the currently-picked rounds. reconcileSplits seeds the default (first pickable) and prunes any
  // selection the round pick no longer supports.
  const splits = SPLIT_ORDER.filter((sp) => rows.some((r) => r.split === sp) || (sp === "train" && control.length));
  if (!state.splits) state.splits = new Set();
  reconcileSplits(rows, splits);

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

// The splits currently selected, in canonical order.
const selectedSplits = () => SPLIT_ORDER.filter((s) => state.splits.has(s));

// Every pickable round key — one per round with completed cells anywhere in the run, plus the no-skill
// baseline (control cells only exist on train). Independent of the split selection: the rounds picked
// here drive which splits are pickable, not the reverse.
function availableKeys(rows, control) {
  const rounds = [...new Set(rows.map((r) => r.round))].sort((a, b) => a - b);
  const keys = rounds.map(String);
  if (control.length) keys.unshift(BASELINE_KEY);
  return keys;
}
const isOn = (k) => (state.sel ? state.sel.has(k) : true);

// The non-baseline rounds currently selected, and the splits that actually carry cells for them — a
// split is only offered once the picked rounds include at least one round it ran.
const selRoundNums = (rows) => [...new Set(rows.map((r) => r.round))].filter((r) => isOn(String(r)));
const pickableSplits = (rows, splits) => {
  const selR = selRoundNums(rows);
  return splits.filter((sp) => rows.some((r) => r.split === sp && selR.includes(r.round)));
};
// Drop any selected split the round pick no longer supports; default to the first pickable one when the
// selection empties out (unless nothing is pickable — e.g. a baseline-only pick).
function reconcileSplits(rows, splits) {
  const pick = pickableSplits(rows, splits);
  for (const s of [...state.splits]) if (!pick.includes(s)) state.splits.delete(s);
  if (pick.length && !pick.some((s) => state.splits.has(s))) state.splits.add(pick[0]);
  return pick;
}

// A key's plot group label, and its stable marker identity — indexed into the FULL available key list
// (not the current selection), so a round keeps its colour/shape while others are toggled. Baseline is
// always gray. The dropdown swatches and the scatter derive from the SAME order, so they always match.
const labelOf = (k) => (k === BASELINE_KEY ? BASELINE_KEY : `round ${dispRound(Number(k))}`);
function keyStyle(keys, k) {
  const i = Math.max(0, keys.indexOf(k));
  return { color: k === BASELINE_KEY ? BASELINE_COLOR : colorAt(i), shape: shapeAt(i) };
}
const swatch = (st) => `<svg class="dd-sw" width="14" height="14" viewBox="0 0 14 14">${markerShape(st.shape, 7, 7, 4.2, `fill="${st.color}"`)}</svg>`;

// The data card: WHAT is plotted — the rounds multi-select (primary) + the derived split multi-select.
// Each control lives in its own slot. The rounds pick drives everything: changing it reconciles which
// splits are pickable and rebuilds ONLY the split dropdown (leaving the rounds panel open); toggling a
// split only redraws (leaving the split panel open). The scatter's controls (axes / models / clusters /
// zoom) are rebuilt by renderScatter into #cmp-scatter-side.
function buildDataCard(ctx, rows, control, splits) {
  const host = $("#cmp-data");
  host.innerHTML = `<div id="cmp-rounds"></div><div id="cmp-splits"></div>`;
  const attemptBy = new Map((ctx.store.run?.attempts || []).map((a) => [a.round, a]));

  const renderSplits = () => {
    const slot = $("#cmp-splits");
    slot.innerHTML = "";
    if (splits.length <= 1) return; // single-split run: nothing to pick
    const pick = pickableSplits(rows, splits); // only splits that ran a currently-picked round
    if (!pick.length) return; // e.g. a baseline-only round pick — no split applies
    slot.append(dropdown({
      label: "split", multi: true,
      groupsDefs: [{ items: pick.map((s) => ({ key: s, label: splitLabel(s) })) }],
      isOn: (s) => state.splits.has(s),
      pick: (s) => {
        state.splits.has(s) ? state.splits.delete(s) : state.splits.add(s);
        if (!pick.some((x) => state.splits.has(x))) state.splits.add(s); // never plot nothing
      },
      summarize: () => { const on = selectedSplits(); return on.length === pick.length ? "all splits" : on.map(splitShort).join(" + "); },
      onChange: () => drawAll(ctx, rows, control), // pickable set is unchanged — just redraw, keep panel open
    }));
  };

  const renderRounds = () => {
    const slot = $("#cmp-rounds");
    slot.innerHTML = "";
    const keys = availableKeys(rows, control);
    const label = (k) => {
      if (k === BASELINE_KEY) return "baseline · no skill";
      const r = Number(k), a = attemptBy.get(r);
      return `round ${dispRound(r)}${r === 0 ? " (seed)" : ""}${a?.accepted === true ? " · kept" : a?.accepted === false ? " · reject" : ""}`;
    };
    slot.append(dropdown({
      label: "rounds", multi: true,
      // each option carries its round's colour swatch (stable per round) — the dropdown doubles as the legend
      groupsDefs: [{ items: keys.map((k) => ({ key: k, label: label(k), html: `${swatch(keyStyle(keys, k))}${esc(label(k))}` })) }],
      isOn,
      pick: (k) => {
        if (!state.sel) state.sel = new Set(keys); // materialize "everything" before the first toggle
        state.sel.has(k) ? state.sel.delete(k) : state.sel.add(k);
        if (!keys.some((x) => state.sel.has(x))) state.sel.add(k); // never plot nothing
      },
      summarize: () => { const n = keys.filter(isOn).length; return n === keys.length ? "all rounds" : `${n}/${keys.length} rounds`; },
      // the round pick changes which splits are pickable — reconcile, rebuild the split dropdown, redraw
      onChange: () => { reconcileSplits(rows, splits); renderSplits(); drawAll(ctx, rows, control); },
    }));
  };

  renderRounds();
  renderSplits();
}

function drawAll(ctx, rows, control) {
  const graph = $("#cmp-graph"), side = $("#cmp-scatter-side"), caption = $("#cmp-caption");
  if (!graph) return;
  const pricing = ctx.store.cfg?.pricing || null;
  const splitsOn = selectedSplits();
  const multi = splitsOn.length > 1;
  const keys = availableKeys(rows, control);
  const selRounds = keys.filter((k) => k !== BASELINE_KEY && isOn(k)).map(Number);
  const withBaseline = keys.includes(BASELINE_KEY) && isOn(BASELINE_KEY);

  // With one split, a point's group is its round (single colour per round). With several, each split·round
  // pair is its own group so the splits stay visually distinct — but colour still tracks the ROUND (all
  // splits of a round share the round's colour, matching the rounds-dropdown swatch), and the differing
  // marker shapes separate the splits within a colour. Every point also carries its round as its `cluster`
  // so the "Round" cluster overlay treats a round as one group regardless of split.
  const roundOf = (round) => `round ${dispRound(round)}`;
  const groupOf = (split, round) => (multi ? `${split} · ${roundOf(round)}` : roundOf(round));
  const points = rows
    .filter((r) => state.splits.has(r.split) && selRounds.includes(r.round))
    .map((r) => cellPoint(r, groupOf(r.split, r.round), roundOf(r.round), `${r.split} · ${r.task}`, pricing));
  if (withBaseline) points.push(...control.map((c) => cellPoint(c, BASELINE_KEY, BASELINE_KEY, `no skill · ${c.task}`, pricing)));
  if (!points.length) { graph.innerHTML = `<div class="empty">no completed cells for this selection.</div>`; side.innerHTML = ""; caption.textContent = ""; return; }

  // Groups drive colour / shape; models are the series filter. The rounds dropdown is the legend, so the
  // scatter's own legend card stays off in both modes. Single split: groupOrder spans EVERY available
  // round key so marker identities stay stable across selections and match the dropdown swatches. Multi
  // split: groups are split·round pairs coloured by their round (adjacent same-round groups get distinct
  // shapes, separating the splits).
  let groupOrder, groupColors;
  if (multi) {
    groupOrder = [];
    groupColors = {};
    if (withBaseline) { groupOrder.push(BASELINE_KEY); groupColors[BASELINE_KEY] = BASELINE_COLOR; }
    for (const r of selRounds) {
      const c = keyStyle(keys, String(r)).color; // the round's own colour, shared across its splits
      for (const sp of splitsOn) { const g = groupOf(sp, r); groupOrder.push(g); groupColors[g] = c; }
    }
  } else {
    groupOrder = keys.map(labelOf);
    groupColors = Object.fromEntries(keys.map((k) => [labelOf(k), keyStyle(keys, k).color]));
  }
  const models = [...new Set(points.map((p) => p.series))].sort();
  renderScatter({ graph, side, caption }, {
    // groupLegend is always off — the rounds dropdown already decides what's plotted, so the scatter's
    // own show/hide legend card would be redundant.
    points, metrics: METRICS, groupOrder, groupLabel: "round", seriesLabel: "model", groupLegend: false,
    seriesDefs: models.map((m, i) => ({ key: m, label: shortModel(m), color: modelStyle(m, i).color })),
    groupColors,
    initial: { x: "cost", y: "score" },
  });
}

function cellPoint(c, group, cluster, sub, pricing) {
  return {
    group, cluster, series: c.model,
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
