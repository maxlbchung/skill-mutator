// History — the iteration chart, ported from skill-eval and adapted to the mutator. A skill's runs are
// the comparable regimes (each its own panel + y-axis); within a run the X axis is the round. All three
// splits plot: the TRAIN suite trajectory, the VALIDATION suite trajectory (the gate suite, auto-run
// every round — dashed, purple in single-model), and TEST-suite data from the ON-DEMAND test timeline
// ("Run test" clicks): each test run contributes points at the tested champion's round, a sparse series.
// The chart compares along ONE dimension at a time — models OR suites (train/validation/test), chosen by
// the "compare" toggle: each member of that dimension is a distinct COLOUR (the only per-series encoding),
// while line texture is reserved for the stats. The non-compared dimension is held to a single value (a
// "suite"/"model" picker appears when both dimensions offer a choice). Controls: no-skill floor · metric ·
// stats · compare · models|suites · fixed suite/model. The
// no-skill floor card (design v3 §4) overlays the bare-agent reference line ("floor") or plots the skill's
// lift over it ("improvement"), per eval model — only when a run was launched with --floor (else the card
// notes there's no data. /api/history returns the per-(run,model) control cells). Run navigation is by
// clicking a faceted panel to pin it + the "‹ all runs" back button (the old run selector is gone).
// Faceted overview or a pinned run with zoom (wheel) / pan (middle-drag) and click-to-analyze → Round Analysis.

import { $, el, api, rowCost, fmtTokens, shortModel, dispRound } from "../lib/util.js";
import {
  dropdown, segToggle, computeStats, niceTicks, markerShape, modelStyle as baseModelStyle,
  clipPolylineRuns, clipPolyToBox, statUsedPositions, zigzagLine,
} from "../lib/charts.js";

export const live = false;

let CTX = null, PRICING = null, DATA = null;
// The no-skill floor (design v3 §4): control cells from each run's seed train eval, kept per (run, model)
// — the bare agent (no skill) on the suite. Drawn as a flat reference line (floor="show") or subtracted
// from the trajectory to show the skill's lift (floor="diff"). Empty when no run measured it (--floor off).
let CONTROL = [];
let sidebarCollapsed = false;
// compareBy: "models" | "suites" — which dimension the colours encode (the "compare" toggle). Its members
// are the coloured series; the OTHER dimension is pinned to one value. `models` (Set) is the multi-select
// of models to colour when comparing models; `conds` (Set) the multi-select of suites (train / validation /
// test — null = "all available") when comparing suites. `fixedSuite` is the single suite drawn when
// comparing models; `fixedModel` the single model drawn when comparing suites (each defaults sensibly; a
// picker appears only when that dimension has >1 member).
// floor: "off" | "show" (overlay the no-skill floor line) | "diff" (plot skill − floor, the lift).
const chartState = { metric: "score", stats: new Set(["mean"]), regimeSel: "all", models: null, floor: "off", conds: null, compareBy: "suites", fixedModel: null, fixedSuite: null };
const floorDiff = () => chartState.floor === "diff";

// Per-model identity (colour), indexed into the skill's model universe so a model keeps its colour across
// redraws. Only the colour is used now — line texture is reserved for the stats, so the shape is dropped.
const allModels = () => DATA?.models || [];
const selectedModels = () => allModels().filter((m) => !chartState.models || chartState.models.has(m));
function modelStyle(model) {
  const i = Math.max(0, allModels().indexOf(model));
  return baseModelStyle(model, i);
}

const STAT_DEFS = [
  { key: "mean", label: "mean", dash: "" },
  { key: "median", label: "median", dash: "8,3,2,3" },
  { key: "min", label: "min", dash: "2,3" },
  { key: "max", label: "max", dash: "2,3" },
  { key: "q1", label: "lower quartile", dash: "6,3" },
  { key: "q3", label: "upper quartile", dash: "6,3" },
];
const METRIC_DEFS = [
  { key: "score", cat: "eval", label: "eval score", fn: (r) => (r.total ? (r.score_sum / r.total) * 100 : null) },
  // Per-cell composite under the run's own value function (server-computed: formula + seed refs —
  // validation cells normalized to the val suite's seed, everything else to the train seed).
  { key: "composite", cat: "eval", label: "composite", fn: (r) => r.composite },
  { key: "cost", cat: "effort", label: "cost ($)", fn: (r) => rowCost(r, PRICING) },
  { key: "steps", cat: "effort", label: "steps", fn: (r) => r.steps },
  { key: "total_tokens", cat: "tokens", label: "total", fn: (r) => (r.input_tokens || 0) + (r.cache_creation_tokens || 0) + (r.cache_read_tokens || 0) + (r.output_tokens || 0) },
  { key: "input", cat: "tokens", label: "input", fn: (r) => r.input_tokens },
  { key: "cache_creation", cat: "tokens", label: "cache creation", fn: (r) => r.cache_creation_tokens },
  { key: "cache_read", cat: "tokens", label: "cache read", fn: (r) => r.cache_read_tokens },
  { key: "output", cat: "tokens", label: "output", fn: (r) => r.output_tokens },
];
const metricDef = () => METRIC_DEFS.find((m) => m.key === chartState.metric) || METRIC_DEFS[0];

export async function render(root, ctx) {
  CTX = ctx;
  PRICING = ctx.store.cfg?.pricing || null;
  root.innerHTML = "";
  if (!ctx.store.skill) { root.append(el("div", { class: "empty" }, "no skill selected.")); return; }
  try { DATA = await api(`/api/history/${encodeURIComponent(ctx.store.skill)}`); }
  catch (e) { root.append(el("div", { class: "empty" }, `could not load history: ${e?.message || e}`)); return; }
  chartState.models = new Set(DATA.models || []); // reset model selection to "all" on each skill load
  chartState.conds = null; // reset the train/validation/test filter to "all available" on each skill load
  chartState.compareBy = (DATA.models || []).length > 1 ? "models" : "suites"; // default: colour by whatever varies most naturally
  chartState.fixedModel = null; chartState.fixedSuite = null; // the fixed-dimension pickers fall back to their defaults
  CONTROL = DATA.control || [];
  if (!CONTROL.length) chartState.floor = "off"; // no baseline data → the card is hidden; don't carry a stale mode in

  root.innerHTML = `
    <div class="chart-layout">
      <div class="chart-main">
        <div class="chart-header">
          <button type="button" class="rg-back chart-back" id="chart-back" hidden>‹ all runs</button>
          <div class="chart-caption" id="chart-caption"></div>
          <div class="chart-toolbar" id="chart-toolbar">
            <button type="button" data-z="in" title="zoom in">+</button>
            <button type="button" data-z="out" title="zoom out">−</button>
            <button type="button" data-z="reset" title="fit">⤢</button>
          </div>
        </div>
        <div id="chart-area"></div>
        <div class="chart-tip" id="chart-tip" hidden></div>
      </div>
      <div class="chart-side-wrap">
        <button class="side-toggle" id="side-toggle" type="button">▶</button>
        <aside class="chart-side" id="chart-side">
          ${CONTROL.length ? `<div class="side-card"><div class="side-card-h">baseline</div><div id="floor-controls"></div></div>` : ""}
          <div class="side-card"><div class="side-card-h">controls</div><div id="chart-controls"></div></div>
          <div class="side-card"><div class="side-card-h">legend</div><div id="chart-legend"></div></div>
        </aside>
      </div>
    </div>`;

  buildControls();
  if (CONTROL.length) buildFloorControl();
  drawChart();

  const sideEl = $("#chart-side"), sideToggle = $("#side-toggle");
  const applyCollapse = () => { sideEl.classList.toggle("collapsed", sidebarCollapsed); sideToggle.textContent = sidebarCollapsed ? "◀" : "▶"; };
  sideToggle.onclick = (e) => { e.stopPropagation(); sidebarCollapsed = !sidebarCollapsed; applyCollapse(); };
  applyCollapse();
}

function buildControls() {
  const host = $("#chart-controls");
  host.innerHTML = "";
  const metricGroups = [...new Set(METRIC_DEFS.map((m) => m.cat))].map((cat) => ({ cat, items: METRIC_DEFS.filter((m) => m.cat === cat).map((m) => ({ key: m.key, label: m.label })) }));
  host.append(
    dropdown({ label: "metric", multi: false, groupsDefs: metricGroups, isOn: (k) => chartState.metric === k, pick: (k) => { chartState.metric = k; }, summarize: () => metricDef().label, onChange: drawChart }),
    dropdown({
      label: "stats", multi: true, groupsDefs: [{ items: STAT_DEFS }],
      isOn: (k) => chartState.stats.has(k),
      pick: (k) => { chartState.stats.has(k) ? chartState.stats.delete(k) : chartState.stats.add(k); if (!chartState.stats.size) chartState.stats.add("mean"); },
      summarize: () => chartState.stats.size === STAT_DEFS.length ? "all stats" : chartState.stats.size <= 2 ? [...chartState.stats].map((k) => STAT_DEFS.find((d) => d.key === k).label).join(", ") : `${chartState.stats.size} stats`,
      onChange: drawChart,
    }));
  // Compare toggle: colour by models OR by suites. Shown only when BOTH dimensions offer a choice (else
  // the sole comparable dimension is forced). Switching rebuilds the controls so the matching multi-select
  // — and the other dimension's single-value picker — swap in.
  if (canCompareModels() && canCompareSuites()) host.append(segToggle({
    label: "compare",
    options: [{ key: "models", label: "models" }, { key: "suites", label: "suites" }],
    current: () => effectiveCompareBy(),
    pick: (k) => { chartState.compareBy = k; },
    onChange: () => { buildControls(); drawChart(); },
  }));

  const cmp = effectiveCompareBy();
  const avail = availableConds();
  if (cmp === "models") {
    // which models to show — each a colour
    host.append(dropdown({
      label: "models", multi: true, groupsDefs: [{ items: allModels().map((m) => ({ key: m, label: shortModel(m) })) }],
      isOn: (k) => chartState.models.has(k),
      pick: (k) => { chartState.models.has(k) ? chartState.models.delete(k) : chartState.models.add(k); if (!chartState.models.size) chartState.models.add(k); },
      summarize: () => { const n = chartState.models.size, t = allModels().length; return n === t ? "all models" : n === 1 ? shortModel([...chartState.models][0]) : `${n}/${t} models`; },
      onChange: drawChart,
    }));
    // the single suite these models are compared on (control cells are train-only, so train is the default)
    if (avail.length > 1) host.append(dropdown({
      label: "suite", multi: false, groupsDefs: [{ items: avail.map((d) => ({ key: d.key, label: d.label })) }],
      isOn: (k) => effectiveFixedSuite() === k,
      pick: (k) => { chartState.fixedSuite = k; },
      summarize: () => avail.find((d) => d.key === effectiveFixedSuite())?.label || "",
      onChange: drawChart,
    }));
  } else {
    // which suites to show — each a colour
    host.append(dropdown({
      label: "suites", multi: true, groupsDefs: [{ items: avail.map((d) => ({ key: d.key, label: d.label })) }],
      isOn: (k) => !chartState.conds || chartState.conds.has(k),
      pick: (k) => {
        if (!chartState.conds) chartState.conds = new Set(avail.map((d) => d.key)); // materialize "all" before the first toggle
        chartState.conds.has(k) ? chartState.conds.delete(k) : chartState.conds.add(k);
        if (!avail.some((d) => chartState.conds.has(d.key))) chartState.conds.add(k); // never draw nothing
      },
      summarize: () => { const on = avail.filter((d) => !chartState.conds || chartState.conds.has(d.key)); return on.length === avail.length ? "all suites" : on.map((d) => d.label).join(", "); },
      onChange: drawChart,
    }));
    // the single model these suites are compared on
    if (allModels().length > 1) host.append(dropdown({
      label: "model", multi: false, groupsDefs: [{ items: allModels().map((m) => ({ key: m, label: shortModel(m) })) }],
      isOn: (k) => effectiveFixedModel() === k,
      pick: (k) => { chartState.fixedModel = k; },
      summarize: () => shortModel(effectiveFixedModel()),
      onChange: drawChart,
    }));
  }
}

// regime = run; iteration = round
function computeRegimes() {
  const byRun = new Map();
  for (const r of DATA.rows) {
    if (!byRun.has(r.run_id)) byRun.set(r.run_id, new Map());
    const m = byRun.get(r.run_id);
    if (!m.has(r.round)) m.set(r.round, []);
    m.get(r.round).push(r);
  }
  const regimes = [];
  for (const run of DATA.runs) {
    const m = byRun.get(run.id);
    if (!m) continue;
    const iters = [...m.entries()].sort((a, b) => a[0] - b[0]).map(([round, rows]) => ({ round, rows }));
    regimes.push({ key: run.id, n: regimes.length + 1, run, iters });
  }
  return regimes;
}

// The three suite splits and their fixed colours (used whenever the chart compares suites). TRAIN and
// VALIDATION are per-round trajectories (validation is the gate suite, auto-run each round); TEST
// (on-demand test runs) is sparse — points only at tested champions' rounds. Suites are told apart by
// COLOUR alone; every suite line is drawn solid so line texture stays free to encode the stat.
const COND_COLOR = { train: "#22c55e", val: "#a78bfa", test: "#f59e0b" };
const COND_DEFS = [
  { key: "train", label: "train", dash: "" },
  { key: "val", label: "validation", dash: "6,3" },
  { key: "test", label: "test", dash: "2,3" },
];
// The splits that actually have rows for this skill — the universe the "suites" comparison picks from.
const availableConds = () => COND_DEFS.filter((d) => DATA?.rows?.some((r) => r.condition === d.key));
const selectedConds = () => availableConds().filter((d) => !chartState.conds || chartState.conds.has(d.key));

// The two comparison dimensions. A dimension is comparable only if it has ≥2 members; when both are, the
// "compare" toggle chooses which one is coloured and a picker pins the other. effectiveCompareBy forces the
// sole comparable dimension when only one qualifies.
const canCompareModels = () => allModels().length >= 2;
const canCompareSuites = () => availableConds().length >= 2;
function effectiveCompareBy() {
  if (canCompareModels() && canCompareSuites()) return chartState.compareBy;
  return canCompareModels() ? "models" : "suites";
}
// The single suite drawn when comparing models (control cells are train-only, so train is the natural
// default); the single model drawn when comparing suites. Each falls back if the stored pick went stale.
function effectiveFixedSuite() {
  const suites = availableConds();
  if (chartState.fixedSuite && suites.some((s) => s.key === chartState.fixedSuite)) return chartState.fixedSuite;
  return suites.some((s) => s.key === "train") ? "train" : (suites[0]?.key || "train");
}
function effectiveFixedModel() {
  const ms = allModels();
  if (ms.length <= 1) return ms[0] || null;
  if (chartState.fixedModel && ms.includes(chartState.fixedModel)) return chartState.fixedModel;
  return ms[0];
}

// One coloured series per member of the compared dimension — COLOUR is the only per-series encoding (line
// texture is reserved for the stats). The non-compared dimension is pinned to a single value, so each
// series maps to exactly one (suite, model) cell population. A small horizontal dodge keeps co-located
// markers of different series from fully overlapping.
function buildSeries() {
  const statKeys = STAT_DEFS.filter((s) => chartState.stats.has(s.key)).map((s) => s.key);
  const cmp = effectiveCompareBy();
  let series;
  if (cmp === "models") {
    const suiteKey = effectiveFixedSuite();
    series = selectedModels().map((m) => ({ key: `m::${m}`, label: shortModel(m), color: modelStyle(m).color, conds: [suiteKey], model: m }));
  } else {
    const model = effectiveFixedModel();
    series = selectedConds().map((g) => ({ key: `s::${g.key}`, label: g.label, color: COND_COLOR[g.key] || "#3b82f6", conds: [g.key], model }));
  }
  const k = series.length, step = 4.5;
  series.forEach((s, i) => { s.shape = "circle"; s.dodge = k > 1 ? (i - (k - 1) / 2) * step : 0; });
  return { statKeys, series, cmp };
}

function effectiveSel(regimes) {
  const sel = chartState.regimeSel;
  if (sel === "all") return "all";
  if (sel && regimes.some((r) => r.key === sel)) return sel;
  return regimes.length ? regimes[regimes.length - 1].key : "all";
}

// The no-skill floor card (skill-eval's skill/control/difference, adapted): off · floor (overlay the bare
// agent's flat reference) · improvement (plot skill − floor, the lift the skill adds). Run navigation moved
// to clicking a faceted panel + the "‹ all runs" back button, so this card replaces the old run selector.
const FLOOR_OPTS = [
  { key: "off", label: "off" },
  { key: "show", label: "baseline" },
  { key: "diff", label: "improvement" },
];
function buildFloorControl() {
  const host = $("#floor-controls");
  if (!host) return;
  host.innerHTML = "";
  host.append(segToggle({
    label: "show", options: FLOOR_OPTS,
    current: () => chartState.floor,
    pick: (k) => { chartState.floor = k; },
    onChange: drawChart,
  }));
}

// The per-(run, model) floor value for the active metric: the mean of md.fn over that run+model's control
// cells. model=null pools all of the run's control cells (the single-model case). null when none exist.
function floorValue(runId, model, md) {
  const vals = CONTROL
    .filter((c) => c.run_id === runId && (!model || c.model === model))
    .map((c) => md.fn(c))
    .filter((v) => v != null && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

// Shift a computeStats() result by a constant (skill − floor): the location stats move, spread (sd) and n
// don't. Used to render the "improvement over floor" view without re-aggregating the raw cells.
function shiftStats(s, d) {
  if (!s) return s;
  const o = { ...s };
  for (const k of ["mean", "median", "min", "max", "q1", "q3"]) if (o[k] != null) o[k] += d;
  return o;
}

function drawChart() {
  const area = $("#chart-area"), caption = $("#chart-caption"), legendBox = $("#chart-legend"), toolbar = $("#chart-toolbar");
  const tip = $("#chart-tip"); if (tip) tip.hidden = true;
  const setEmpty = (msg) => { area.classList.remove("faceted"); area.innerHTML = `<div class="empty">${msg}</div>`; caption.textContent = ""; legendBox.innerHTML = ""; };
  if (!DATA.rows.length) return setEmpty("No completed evaluations yet for this skill.");
  const regimes = computeRegimes();
  if (!regimes.length) return setEmpty("No data for this selection.");
  const sel = effectiveSel(regimes);

  const { series, statKeys, cmp } = buildSeries();
  const md = metricDef();
  let baseTitle = md.label;
  if (chartState.floor === "show") baseTitle += " + baseline";
  else if (floorDiff()) baseTitle += " — improvement over baseline";
  const titleHtml = baseTitle.charAt(0).toUpperCase() + baseTitle.slice(1);

  // legend — the compared dimension (model / suite) differs by COLOUR only; line texture (dash) is the stat.
  const swLine = (dash, color) => `<svg class="leg-sw" width="30" height="12"><line x1="1" y1="6" x2="29" y2="6" stroke="${color}" stroke-width="2.3" stroke-dasharray="${dash}"/></svg>`;
  const swZig = (color) => `<svg class="leg-sw" width="30" height="12">${zigzagLine(2, 28, 6, color, { amp: 3, per: 8, width: 1.6 })}</svg>`;
  let lg = `<div class="leg-h">${cmp === "models" ? "model" : "suite"}</div>`;
  for (const s of series) lg += `<div class="leg-item">${swLine("", s.color)}<span>${s.label}</span></div>`;
  const dashGroups = new Map();
  for (const sk of statKeys) { const d = STAT_DEFS.find((x) => x.key === sk); if (!dashGroups.has(d.dash)) dashGroups.set(d.dash, []); dashGroups.get(d.dash).push(d.label); }
  if (dashGroups.size) { lg += `<div class="leg-h">line style</div>`; for (const [dash, labels] of dashGroups) lg += `<div class="leg-item">${swLine(dash, "#e2e8f0")}<span>${labels.join(" / ")}</span></div>`; }
  // Baseline key: the flat reference (show) or the zero line it becomes under "improvement".
  if (chartState.floor === "show") { lg += `<div class="leg-h">reference</div><div class="leg-item">${swZig(cmp === "models" ? "#e2e8f0" : "#f59e0b")}<span>baseline (no skill)${cmp === "models" ? " · per model" : ""}</span></div>`; }
  else if (floorDiff()) { lg += `<div class="leg-h">reference</div><div class="leg-item">${swLine("4,3", "#64748b")}<span>0 = baseline</span></div>`; }
  legendBox.innerHTML = lg;

  const backBtn = $("#chart-back");
  if (sel === "all") {
    caption.innerHTML = `${titleHtml} <span class="cap-detail">· ${regimes.length} run${regimes.length === 1 ? "" : "s"} (faceted)</span>`;
    if (backBtn) backBtn.hidden = true;
    if (toolbar) toolbar.style.visibility = "hidden";
    area.classList.add("faceted");
    area.innerHTML = "";
    for (const r of regimes) {
      const host = el("div", { class: "rg-panel" }, el("div", { class: "rg-label", html: regimeLabel(r) }), el("div", { class: "rg-svg" }));
      host.onclick = () => { chartState.regimeSel = r.key; drawChart(); };
      area.appendChild(host);
      renderRegimePanel(host, r, { interactive: false });
    }
  } else {
    const pinned = regimes.find((r) => r.key === sel) || regimes[regimes.length - 1];
    caption.innerHTML = `${titleHtml} <span class="cap-detail">· run ${pinned.run.id.slice(0, 8)} · ${suitesLabel(pinned.run)}</span>`;
    if (backBtn) { backBtn.hidden = false; backBtn.onclick = () => { chartState.regimeSel = "all"; drawChart(); }; }
    if (toolbar) toolbar.style.visibility = "visible";
    area.classList.remove("faceted");
    area.innerHTML = "";
    const host = el("div", { class: "rg-panel single" }, el("div", { class: "rg-svg" }));
    area.appendChild(host);
    renderRegimePanel(host, pinned, { interactive: true });
  }
}

// The run's suite triple, in split order: train / validation / test (absent parts skipped).
function suitesLabel(run) {
  return [run.suite, run.val, run.holdout].filter(Boolean).join(" / ");
}

function regimeLabel(r) {
  return `<strong>run ${r.run.id.slice(0, 8)}</strong> · ${suitesLabel(r.run)} · ${r.iters.length} round${r.iters.length === 1 ? "" : "s"}`;
}

function fmtYMag(v) {
  const m = chartState.metric;
  if (m === "cost") return "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4));
  if (m === "score") return v.toFixed(0) + "%";
  if (m === "composite") return v.toFixed(2);
  return Math.abs(v) >= 1000 ? fmtTokens(v) : Number.isInteger(v) ? String(v) : v.toFixed(2);
}
function fmtY(v) {
  if (floorDiff()) { const s = v > 0 ? "+" : v < 0 ? "-" : ""; return `Δ${s}${fmtYMag(Math.abs(v))}`; }
  return fmtYMag(v);
}
function fmtStat(v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const m = chartState.metric;
  if (m === "cost") return "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4));
  if (m === "score") return v.toFixed(1) + "%";
  if (m === "composite") return v.toFixed(3);
  return Math.abs(v) >= 1000 ? fmtTokens(v) : Number.isInteger(v) ? String(v) : v.toFixed(2);
}

// The per-replicate values behind a point; the one(s) that determine this stat (sk) are brightened.
function memberBlock(title, members, sk) {
  if (!members?.length) return "";
  const n = members.length;
  const usedPos = statUsedPositions(sk, n);
  let usedSet = null;
  if (usedPos) { const order = members.map((_, i) => i).sort((a, b) => members[a].value - members[b].value); usedSet = new Set([...usedPos].map((pos) => order[pos])); }
  const rows = members.map((m, i) => `<div class="tip-val ${!usedSet || usedSet.has(i) ? "used" : "unused"}">${m.label}: ${fmtStat(m.value)}</div>`).join("");
  return `<div class="tip-sub">${n} ${title}</div><div class="tip-vals">${rows}</div>`;
}

function renderRegimePanel(host, regime, { interactive }) {
  const area = host.querySelector(".rg-svg");
  const iters = regime.iters;
  const { series, statKeys, cmp } = buildSeries();
  const md = metricDef();

  const memberize = (rows, conds, model) => rows.filter((r) => conds.includes(r.condition) && (!model || r.model === model)).map((r) => ({ label: `${r.task} · rep ${r.replicate}`, value: md.fn(r) })).filter((m) => m.value != null && Number.isFinite(m.value));

  // Per-series no-skill floor for THIS run (one per model). In "improvement" mode every value is the
  // skill minus its model's floor (computeStats shifts by the constant); a series with no floor drops out.
  const diff = floorDiff();
  const floorBySeries = {};
  for (const s of series) floorBySeries[s.key] = floorValue(regime.run.id, s.model, md);

  const perIter = iters.map((it) => {
    const out = {};
    for (const s of series) {
      const mem = memberize(it.rows, s.conds, s.model);
      let stats = computeStats(mem.map((m) => m.value)), members = mem;
      if (diff) {
        const f = floorBySeries[s.key];
        if (f == null || stats == null) { stats = null; members = []; }
        else { stats = shiftStats(stats, -f); members = mem.map((m) => ({ ...m, value: m.value - f })); }
      }
      out[s.key] = { stats, members };
    }
    return out;
  });

  const n = iters.length;
  let yLo = Infinity, yHi = -Infinity;
  for (const st of perIter) for (const s of series) { const ss = st[s.key]?.stats; if (!ss) continue; for (const k of statKeys) { const v = ss[k]; if (v != null) { yLo = Math.min(yLo, v); yHi = Math.max(yHi, v); } } }
  // "floor" overlay: pull the flat reference line(s) into view even when they sit outside the trajectory.
  if (chartState.floor === "show") for (const s of series) { const f = floorBySeries[s.key]; if (f != null) { yLo = Math.min(yLo, f); yHi = Math.max(yHi, f); } }
  // In "improvement" mode a run with no floor leaves every series empty — say so rather than draw a bare axis.
  if (!Number.isFinite(yLo)) { area.innerHTML = `<div class="empty" style="padding:1rem">${diff ? "No baseline data for this run." : "No data for this selection."}</div>`; return; }
  if (diff) { yLo = Math.min(yLo, 0); yHi = Math.max(yHi, 0); } // keep the 0 (= no-skill) line in frame
  if (yLo === yHi) { yLo -= 1; yHi += 1; }
  let yBase;
  if (chartState.metric === "score" && !diff) yBase = [0, 100];
  else { const yt0 = niceTicks(yLo, yHi, 5); yBase = [yt0[0], yt0[yt0.length - 1]]; }
  const xBase = n > 1 ? [-0.4, n - 1 + 0.4] : [-0.6, 0.6];

  const arect = area.getBoundingClientRect();
  const W = arect.width > 50 ? Math.round(arect.width) : 900;
  const H = arect.height > 50 ? Math.round(arect.height) : (interactive ? 460 : 220);
  const padL = 60, padR = 18, padT = 14, padB = 46;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const dom = { x0: xBase[0], x1: xBase[1], y0: yBase[0], y1: yBase[1] };
  const sx = (i) => padL + ((i - dom.x0) / (dom.x1 - dom.x0)) * plotW;
  const sy = (v) => padT + plotH - ((v - dom.y0) / (dom.y1 - dom.y0)) * plotH;
  const ix = (px) => dom.x0 + ((px - padL) / plotW) * (dom.x1 - dom.x0);
  const iv = (py) => dom.y0 + ((padT + plotH - py) / plotH) * (dom.y1 - dom.y0);

  const clipPad = 8;
  area.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="iter-chart">` +
    `<defs><clipPath id="clip-${regime.key}"><rect x="${padL}" y="${(padT - clipPad).toFixed(1)}" width="${plotW}" height="${(plotH + 2 * clipPad).toFixed(1)}"></rect></clipPath></defs>` +
    `<g class="axes"></g><g class="plot" clip-path="url(#clip-${regime.key})"></g></svg>`;
  const svgEl = area.querySelector("svg");
  const axesG = svgEl.querySelector(".axes");
  const plotG = svgEl.querySelector(".plot");
  const cullBox = { xmin: padL - 16, xmax: padL + plotW + 16, ymin: padT - clipPad - 16, ymax: padT + plotH + clipPad + 16 };
  const inBox = (x, y) => x >= cullBox.xmin && x <= cullBox.xmax && y >= cullBox.ymin && y <= cullBox.ymax;

  const bandPath = (gk, loK, hiK, color, opacity, dodge = 0) => {
    const top = [], bot = [];
    perIter.forEach((st, i) => { const s = st[gk]?.stats; if (s && s[loK] != null && s[hiK] != null) { top.push({ x: sx(i) + dodge, y: sy(s[hiK]) }); bot.push({ x: sx(i) + dodge, y: sy(s[loK]) }); } });
    if (!top.length) return "";
    const ring = clipPolyToBox(top.concat(bot.reverse()), cullBox);
    if (ring.length < 3) return "";
    return `<polygon points="${ring.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${color}" opacity="${opacity}" stroke="none"/>`;
  };

  function renderAxes() {
    let a = "";
    for (const t of niceTicks(dom.y0, dom.y1, 5)) {
      if (t < dom.y0 - 1e-9 || t > dom.y1 + 1e-9) continue;
      const y = sy(t);
      a += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="grid"/><text x="${padL - 8}" y="${(y + 4).toFixed(1)}" class="ytick">${fmtY(t)}</text>`;
    }
    const i0 = Math.max(0, Math.ceil(dom.x0 - 1e-9)), i1 = Math.min(n - 1, Math.floor(dom.x1 + 1e-9));
    const step = Math.max(1, Math.ceil((i1 - i0 + 1) / Math.max(1, Math.floor(plotW / 70))));
    for (let i = i0; i <= i1; i += step) {
      const x = sx(i);
      a += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" class="grid gridx"/><text x="${x.toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" class="xtick">round ${dispRound(iters[i].round)}</text>`;
    }
    a += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${(padT + plotH).toFixed(1)}" class="axisline"/>`;
    a += `<line x1="${padL}" y1="${(padT + plotH).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH).toFixed(1)}" class="axisline"/>`;
    a += `<text x="${(padL + plotW / 2).toFixed(0)}" y="${(H - 4).toFixed(0)}" class="axis-title">round</text>`;
    if (diff && dom.y0 < 0 && dom.y1 > 0) { const yz = sy(0); a += `<line x1="${padL}" y1="${yz.toFixed(1)}" x2="${W - padR}" y2="${yz.toFixed(1)}" class="zeroline"/>`; }
    axesG.innerHTML = a;
  }

  let hitPoints = [];
  function renderPlot() {
    let p = "", hits = "";
    hitPoints = [];
    for (const s of series) {
      if (chartState.stats.has("min") && chartState.stats.has("max")) p += bandPath(s.key, "min", "max", s.color, 0.08, s.dodge);
      if (chartState.stats.has("q1") && chartState.stats.has("q3")) p += bandPath(s.key, "q1", "q3", s.color, 0.16, s.dodge);
    }
    // No-skill floor: a flat reference line per series, beneath the trajectory. Zigzag texture so it reads
    // apart from the skill line; series colour when comparing models (one floor per model), amber when
    // comparing suites (all series share the pinned model's single floor). Shifted horizontally per series
    // (the same dodge as the markers), which offsets the zigzag's PHASE so identical floors interleave
    // instead of drawing one on top of the other. (Clipped by the plot.)
    if (chartState.floor === "show") {
      for (const s of series) {
        const f = floorBySeries[s.key];
        if (f == null) continue;
        const y = sy(f);
        if (y < padT - clipPad - 4 || y > padT + plotH + clipPad + 4) continue;
        const dodge = s.dodge || 0;
        p += zigzagLine(padL + dodge, padL + plotW + dodge, y, cmp === "models" ? s.color : "#f59e0b", { amp: 2.4, per: 9, width: 1.5, opacity: 0.85 });
      }
    }
    for (const s of series) {
      const dodge = s.dodge || 0;
      for (const sk of statKeys) {
        const def = STAT_DEFS.find((d) => d.key === sk);
        const dash = def.dash; // line texture encodes the stat only (mean solid, others dashed)
        const pts = [];
        perIter.forEach((st, i) => { const v = st[s.key]?.stats?.[sk]; if (v != null) pts.push({ x: sx(i) + dodge, y: sy(v), i }); });
        if (!pts.length) continue;
        const isMean = sk === "mean", isMedian = sk === "median";
        const sw = isMean ? 2.4 : isMedian ? 2 : 1.4, op = isMean ? 1 : isMedian ? 0.95 : 0.82;
        for (const run of clipPolylineRuns(pts, cullBox)) p += `<polyline points="${run.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(" ")}" fill="none" stroke="${s.color}" stroke-width="${sw}" stroke-dasharray="${dash}" opacity="${op}"/>`;
        const fillAttr = `fill="${s.color}"`;
        for (const q of pts) {
          if (!inBox(q.x, q.y)) continue;
          p += markerShape(s.shape, q.x, q.y, isMean ? 3.2 : 2.4, fillAttr);
          if (interactive) { hits += `<circle class="pt" cx="${q.x.toFixed(1)}" cy="${q.y.toFixed(1)}" r="9" fill="transparent"/>`; hitPoints.push({ x: q.x, y: q.y, ds: { g: s.key, i: q.i, sk } }); }
        }
      }
    }
    plotG.innerHTML = p + hits;
    if (interactive) { const els = plotG.querySelectorAll(".pt"); hitPoints.forEach((hp, j) => { hp.el = els[j]; }); }
  }

  const tip = $("#chart-tip");
  const renderView = () => { if (tip) tip.hidden = true; renderAxes(); renderPlot(); };

  if (interactive) {
    let rafPending = false;
    const schedule = () => { if (rafPending) return; rafPending = true; requestAnimationFrame(() => { rafPending = false; renderView(); }); };
    let svgRect = svgEl.getBoundingClientRect();
    const onVP = () => { if (!svgEl.isConnected) { window.removeEventListener("scroll", onVP, true); window.removeEventListener("resize", onVP); return; } svgRect = svgEl.getBoundingClientRect(); };
    window.addEventListener("scroll", onVP, true);
    window.addEventListener("resize", onVP);
    const minXW = (xBase[1] - xBase[0]) / 50, minYW = (yBase[1] - yBase[0]) / 50;
    const zoomAt = (cx, cy, f) => {
      const xw = clamp((dom.x1 - dom.x0) * f, minXW, xBase[1] - xBase[0]);
      const yw = clamp((dom.y1 - dom.y0) * f, minYW, yBase[1] - yBase[0]);
      const rx = (cx - dom.x0) / (dom.x1 - dom.x0), ry = (cy - dom.y0) / (dom.y1 - dom.y0);
      const x0 = clamp(cx - rx * xw, xBase[0], xBase[1] - xw), y0 = clamp(cy - ry * yw, yBase[0], yBase[1] - yw);
      dom.x0 = x0; dom.x1 = x0 + xw; dom.y0 = y0; dom.y1 = y0 + yw; schedule();
    };
    svgEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      const pxX = clamp((e.clientX - svgRect.left) / svgRect.width * W, padL, padL + plotW);
      const pxY = clamp((e.clientY - svgRect.top) / svgRect.height * H, padT, padT + plotH);
      zoomAt(ix(pxX), iv(pxY), e.deltaY < 0 ? 0.85 : 1 / 0.85);
    }, { passive: false });
    svgEl.addEventListener("mousedown", (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY, d0 = { ...dom }, xw = d0.x1 - d0.x0, yw = d0.y1 - d0.y0;
      svgEl.classList.add("panning");
      const mv = (ev) => {
        const ddx = ((ev.clientX - startX) / svgRect.width * W) / plotW * xw, ddy = ((ev.clientY - startY) / svgRect.height * H) / plotH * yw;
        const x0 = clamp(d0.x0 - ddx, xBase[0], xBase[1] - xw), y0 = clamp(d0.y0 + ddy, yBase[0], yBase[1] - yw);
        dom.x0 = x0; dom.x1 = x0 + xw; dom.y0 = y0; dom.y1 = y0 + yw; schedule();
      };
      const up = () => { svgEl.classList.remove("panning"); window.removeEventListener("mousemove", mv); window.removeEventListener("mouseup", up); };
      window.addEventListener("mousemove", mv); window.addEventListener("mouseup", up);
    });
    svgEl.addEventListener("auxclick", (e) => { if (e.button === 1) e.preventDefault(); });
    const tb = $("#chart-toolbar");
    if (tb) for (const b of tb.querySelectorAll("button")) b.onclick = (e) => {
      e.stopPropagation();
      const cx = (dom.x0 + dom.x1) / 2, cy = (dom.y0 + dom.y1) / 2;
      if (b.dataset.z === "in") zoomAt(cx, cy, 0.8);
      else if (b.dataset.z === "out") zoomAt(cx, cy, 1.25);
      else { dom.x0 = xBase[0]; dom.x1 = xBase[1]; dom.y0 = yBase[0]; dom.y1 = yBase[1]; renderView(); }
    };

    // click-to-analyze
    if (tip) tip.onclick = (e) => e.stopPropagation();
    const PICK = 14;
    const nearest = (e) => { const cx = (e.clientX - svgRect.left) / svgRect.width * W, cy = (e.clientY - svgRect.top) / svgRect.height * H; let best = null, bd = PICK * PICK; for (const hp of hitPoints) { const dx = hp.x - cx, dy = hp.y - cy, d = dx * dx + dy * dy; if (d <= bd) { bd = d; best = hp; } } return best; };
    let hov = null;
    svgEl.addEventListener("mousemove", (e) => { if (svgEl.classList.contains("panning")) return; const el2 = nearest(e)?.el || null; if (el2 === hov) return; if (hov) hov.classList.remove("hov"); hov = el2; if (hov) hov.classList.add("hov"); svgEl.style.cursor = el2 ? "pointer" : ""; });
    svgEl.addEventListener("mouseleave", () => { if (hov) { hov.classList.remove("hov"); hov = null; } svgEl.style.cursor = ""; });
    svgEl.addEventListener("click", (e) => {
      const hp = nearest(e); if (!hp) return;
      e.stopPropagation();
      plotG.querySelectorAll(".pt.sel").forEach((el2) => el2.classList.remove("sel"));
      if (hp.el) hp.el.classList.add("sel");
      const rich = perIter[hp.ds.i]?.[hp.ds.g];
      const it = iters[hp.ds.i];
      const g = series.find((x) => x.key === hp.ds.g);
      const sk = hp.ds.sk;
      const statLabel = STAT_DEFS.find((s) => s.key === sk).label;
      const f = diff ? floorBySeries[hp.ds.g] : null;
      const body = `<div class="tip-row"><b>${statLabel}${diff ? " Δ" : ""}</b>: ${fmtStat(rich?.stats?.[sk])}</div>`
        + (diff && f != null ? `<div class="tip-sub">skill − baseline (${fmtStat(f)})</div>` : "")
        + memberBlock("cells", rich?.members, sk);
      tip.innerHTML = `<div class="tip-h">${md.label}${diff ? " · Δ vs baseline" : ""} · ${g?.label || hp.ds.g}</div><div class="tip-sub">run ${regime.run.id.slice(0, 8)} · round ${dispRound(it.round)}</div>${body}<button type="button" class="tip-open">open round ${dispRound(it.round)} in Round Analysis →</button>`;
      tip.hidden = false;
      const cr = hp.el.getBoundingClientRect(), mr = $(".chart-main").getBoundingClientRect();
      let left = cr.right - mr.left + 12; if (left + tip.offsetWidth > mr.width) left = cr.left - mr.left - tip.offsetWidth - 12;
      let top = clamp(cr.top - mr.top + cr.height / 2 - tip.offsetHeight / 2, 4, Math.max(4, mr.height - tip.offsetHeight - 4));
      tip.style.left = Math.max(4, left) + "px"; tip.style.top = top + "px";
      const ob = tip.querySelector(".tip-open");
      // Round Analysis has train/test panes; validation data shows alongside train there, so a
      // validation point opens the round's train pane.
      if (ob) ob.onclick = (ev) => { ev.stopPropagation(); tip.hidden = true; CTX.go("run", { run: regime.run.id, round: it.round, split: g.conds[0] === "val" ? "train" : g.conds[0] }); };
    });
  }

  renderView();
}
