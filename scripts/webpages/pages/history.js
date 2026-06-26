// History — the iteration chart, ported from skill-eval and adapted to the mutator. A skill's runs are
// the comparable regimes (each its own panel + y-axis); within a run the X axis is the round; the two
// conditions are train (the run's suite) and test (its holdout). Controls: type (train / test / both /
// difference) · metric · stats. Faceted overview or a pinned run with zoom (wheel) / pan (middle-drag)
// and click-to-analyze a point → opens that round in Run Analysis. Driven by /api/history/:skill.

import { $, el, api, rowCost, fmtTokens } from "../lib/util.js";
import {
  dropdown, segToggle, computeStats, diffStats, niceTicks, markerShape,
  clipPolylineRuns, clipPolyToBox, statUsedPositions,
} from "../lib/charts.js";

export const live = false;

let CTX = null, PRICING = null, DATA = null;
let sidebarCollapsed = false;
const chartState = { type: "both", metric: "score", stats: new Set(["mean"]), regimeSel: "all" };

const TYPE_DEFS = [
  { key: "train", label: "train" },
  { key: "test", label: "test (holdout)" },
  { key: "both", label: "train vs test" },
  { key: "difference", label: "difference" },
];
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
          <div class="side-card"><div class="side-card-h">run (regime)</div><div id="regime-controls"></div></div>
          <div class="side-card"><div class="side-card-h">controls</div><div id="chart-controls"></div></div>
          <div class="side-card"><div class="side-card-h">legend</div><div id="chart-legend"></div></div>
        </aside>
      </div>
    </div>`;

  buildControls();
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
    dropdown({ label: "type", multi: false, groupsDefs: [{ items: TYPE_DEFS }], isOn: (k) => chartState.type === k, pick: (k) => { chartState.type = k; }, summarize: () => TYPE_DEFS.find((d) => d.key === chartState.type).label, onChange: drawChart }),
    dropdown({ label: "metric", multi: false, groupsDefs: metricGroups, isOn: (k) => chartState.metric === k, pick: (k) => { chartState.metric = k; }, summarize: () => metricDef().label, onChange: drawChart }),
    dropdown({
      label: "stats", multi: true, groupsDefs: [{ items: STAT_DEFS }],
      isOn: (k) => chartState.stats.has(k),
      pick: (k) => { chartState.stats.has(k) ? chartState.stats.delete(k) : chartState.stats.add(k); if (!chartState.stats.size) chartState.stats.add("mean"); },
      summarize: () => chartState.stats.size === STAT_DEFS.length ? "all stats" : chartState.stats.size <= 2 ? [...chartState.stats].map((k) => STAT_DEFS.find((d) => d.key === k).label).join(", ") : `${chartState.stats.size} stats`,
      onChange: drawChart,
    }));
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

function buildSeries() {
  const groups =
    chartState.type === "both" ? [{ key: "train", color: "#22c55e", conds: ["train"] }, { key: "test", color: "#f59e0b", conds: ["test"] }]
    : chartState.type === "difference" ? [{ key: "difference", color: "#3b82f6", conds: ["train", "test"], diff: true }]
    : chartState.type === "test" ? [{ key: "test", color: "#f59e0b", conds: ["test"] }]
    : [{ key: "train", color: "#22c55e", conds: ["train"] }];
  const statKeys = STAT_DEFS.filter((s) => chartState.stats.has(s.key)).map((s) => s.key);
  return { groups, statKeys };
}

function effectiveSel(regimes) {
  const sel = chartState.regimeSel;
  if (sel === "all") return "all";
  if (sel && regimes.some((r) => r.key === sel)) return sel;
  return regimes.length ? regimes[regimes.length - 1].key : "all";
}

function buildRegimeControl(regimes) {
  const host = $("#regime-controls");
  if (!host) return;
  host.innerHTML = "";
  const opts = [{ key: "all", label: "all (faceted)" }, ...regimes.map((r) => ({ key: r.key, label: `run ${r.run.id.slice(0, 8)} (${r.iters.length}rd)` }))];
  host.append(dropdown({
    label: "show", multi: false, groupsDefs: [{ items: opts }],
    isOn: (k) => effectiveSel(regimes) === k,
    pick: (k) => { chartState.regimeSel = k; },
    summarize: () => { const k = effectiveSel(regimes); return opts.find((o) => o.key === k)?.label ?? "latest"; },
    onChange: drawChart,
  }));
}

function drawChart() {
  const area = $("#chart-area"), caption = $("#chart-caption"), legendBox = $("#chart-legend"), toolbar = $("#chart-toolbar");
  const tip = $("#chart-tip"); if (tip) tip.hidden = true;
  const setEmpty = (msg) => { area.classList.remove("faceted"); area.innerHTML = `<div class="empty">${msg}</div>`; caption.textContent = ""; legendBox.innerHTML = ""; const rc = $("#regime-controls"); if (rc) rc.innerHTML = ""; };
  if (!DATA.rows.length) return setEmpty("No completed evaluations yet for this skill.");
  const regimes = computeRegimes();
  buildRegimeControl(regimes);
  if (!regimes.length) return setEmpty("No data for this selection.");
  const sel = effectiveSel(regimes);

  const { groups, statKeys } = buildSeries();
  const md = metricDef();
  const typeLabel = { train: "train", test: "test (holdout)", both: "train vs test", difference: "train − test" }[chartState.type];
  const baseTitle = `${md.label} — ${typeLabel}`;
  const titleHtml = baseTitle.charAt(0).toUpperCase() + baseTitle.slice(1);

  // legend
  const swLine = (dash, color) => `<svg class="leg-sw" width="30" height="12"><line x1="1" y1="6" x2="29" y2="6" stroke="${color}" stroke-width="2.3" stroke-dasharray="${dash}"/></svg>`;
  let lg = `<div class="leg-h">series</div>`;
  for (const g of groups) lg += `<div class="leg-item">${swLine("", g.color)}<span>${g.key}</span></div>`;
  const dashGroups = new Map();
  for (const sk of statKeys) { const d = STAT_DEFS.find((x) => x.key === sk); if (!dashGroups.has(d.dash)) dashGroups.set(d.dash, []); dashGroups.get(d.dash).push(d.label); }
  if (dashGroups.size) { lg += `<div class="leg-h">line style</div>`; for (const [dash, labels] of dashGroups) lg += `<div class="leg-item">${swLine(dash, "#e2e8f0")}<span>${labels.join(" / ")}</span></div>`; }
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
    caption.innerHTML = `${titleHtml} <span class="cap-detail">· run ${pinned.run.id.slice(0, 8)} · ${pinned.run.suite}${pinned.run.holdout ? " / " + pinned.run.holdout : ""}</span>`;
    if (backBtn) { backBtn.hidden = false; backBtn.onclick = () => { chartState.regimeSel = "all"; drawChart(); }; }
    if (toolbar) toolbar.style.visibility = "visible";
    area.classList.remove("faceted");
    area.innerHTML = "";
    const host = el("div", { class: "rg-panel single" }, el("div", { class: "rg-svg" }));
    area.appendChild(host);
    renderRegimePanel(host, pinned, { interactive: true });
  }
}

function regimeLabel(r) {
  return `<strong>run ${r.run.id.slice(0, 8)}</strong> · ${r.run.suite}${r.run.holdout ? " / " + r.run.holdout : ""} · ${r.iters.length} round${r.iters.length === 1 ? "" : "s"}`;
}

function fmtYMag(v) {
  const m = chartState.metric;
  if (m === "cost") return "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4));
  if (m === "score") return v.toFixed(0) + "%";
  return Math.abs(v) >= 1000 ? fmtTokens(v) : Number.isInteger(v) ? String(v) : v.toFixed(2);
}
function fmtY(v) {
  if (chartState.type === "difference") { const s = v > 0 ? "+" : v < 0 ? "-" : ""; return `Δ${s}${fmtYMag(Math.abs(v))}`; }
  return fmtYMag(v);
}
function fmtStat(v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const m = chartState.metric;
  if (m === "cost") return "$" + (Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4));
  if (m === "score") return v.toFixed(1) + "%";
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
  const { groups, statKeys } = buildSeries();
  const md = metricDef();

  const memberize = (rows, conds) => rows.filter((r) => conds.includes(r.condition)).map((r) => ({ label: `${r.task} · rep ${r.replicate}`, value: md.fn(r) })).filter((m) => m.value != null && Number.isFinite(m.value));

  const perIter = iters.map((it) => {
    const out = {};
    for (const g of groups) {
      if (g.diff) {
        const trainM = memberize(it.rows, ["train"]);
        const testM = memberize(it.rows, ["test"]);
        const ts = computeStats(trainM.map((m) => m.value));
        const es = computeStats(testM.map((m) => m.value));
        out[g.key] = { stats: diffStats(ts, es), diff: true, trainM, testM, ts, es };
      } else {
        const mem = memberize(it.rows, g.conds);
        out[g.key] = { stats: computeStats(mem.map((m) => m.value)), members: mem };
      }
    }
    return out;
  });

  const n = iters.length;
  let yLo = Infinity, yHi = -Infinity;
  for (const st of perIter) for (const g of groups) { const ss = st[g.key]?.stats; if (!ss) continue; for (const k of statKeys) { const v = ss[k]; if (v != null) { yLo = Math.min(yLo, v); yHi = Math.max(yHi, v); } } }
  if (!Number.isFinite(yLo)) { area.innerHTML = `<div class="empty" style="padding:1rem">No data for this selection.</div>`; return; }
  if (yLo === yHi) { yLo -= 1; yHi += 1; }
  let yBase;
  if (chartState.metric === "score" && chartState.type !== "difference") yBase = [0, 100];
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

  const bandPath = (gk, loK, hiK, color, opacity) => {
    const top = [], bot = [];
    perIter.forEach((st, i) => { const s = st[gk]?.stats; if (s && s[loK] != null && s[hiK] != null) { top.push({ x: sx(i), y: sy(s[hiK]) }); bot.push({ x: sx(i), y: sy(s[loK]) }); } });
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
      a += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" class="grid gridx"/><text x="${x.toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" class="xtick">round ${iters[i].round}</text>`;
    }
    a += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${(padT + plotH).toFixed(1)}" class="axisline"/>`;
    a += `<line x1="${padL}" y1="${(padT + plotH).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH).toFixed(1)}" class="axisline"/>`;
    a += `<text x="${(padL + plotW / 2).toFixed(0)}" y="${(H - 4).toFixed(0)}" class="axis-title">round</text>`;
    if (chartState.type === "difference" && dom.y0 < 0 && dom.y1 > 0) { const yz = sy(0); a += `<line x1="${padL}" y1="${yz.toFixed(1)}" x2="${W - padR}" y2="${yz.toFixed(1)}" class="zeroline"/>`; }
    axesG.innerHTML = a;
  }

  let hitPoints = [];
  function renderPlot() {
    let p = "", hits = "";
    hitPoints = [];
    for (const g of groups) {
      if (chartState.stats.has("min") && chartState.stats.has("max")) p += bandPath(g.key, "min", "max", g.color, 0.08);
      if (chartState.stats.has("q1") && chartState.stats.has("q3")) p += bandPath(g.key, "q1", "q3", g.color, 0.16);
    }
    for (const g of groups) {
      for (const sk of statKeys) {
        const def = STAT_DEFS.find((d) => d.key === sk);
        const pts = [];
        perIter.forEach((st, i) => { const v = st[g.key]?.stats?.[sk]; if (v != null) pts.push({ x: sx(i), y: sy(v), i }); });
        if (!pts.length) continue;
        const isMean = sk === "mean", isMedian = sk === "median";
        const sw = isMean ? 2.4 : isMedian ? 2 : 1.4, op = isMean ? 1 : isMedian ? 0.95 : 0.82;
        for (const run of clipPolylineRuns(pts, cullBox)) p += `<polyline points="${run.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(" ")}" fill="none" stroke="${g.color}" stroke-width="${sw}" stroke-dasharray="${def.dash}" opacity="${op}"/>`;
        for (const q of pts) {
          if (!inBox(q.x, q.y)) continue;
          p += markerShape("circle", q.x, q.y, isMean ? 3.2 : 2.4, `fill="${g.color}"`);
          if (interactive) { hits += `<circle class="pt" cx="${q.x.toFixed(1)}" cy="${q.y.toFixed(1)}" r="9" fill="transparent"/>`; hitPoints.push({ x: q.x, y: q.y, ds: { g: g.key, i: q.i, sk } }); }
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
      const g = groups.find((x) => x.key === hp.ds.g);
      const sk = hp.ds.sk;
      const statLabel = STAT_DEFS.find((s) => s.key === sk).label;
      let body;
      if (rich?.diff) body = `<div class="tip-row"><b>${statLabel} Δ</b>: ${fmtStat(rich.stats?.[sk])}</div><div class="tip-sub">train ${fmtStat(rich.ts?.[sk])} − test ${fmtStat(rich.es?.[sk])}</div>` + memberBlock("train cells", rich.trainM, sk) + memberBlock("test cells", rich.testM, sk);
      else body = `<div class="tip-row"><b>${statLabel}</b>: ${fmtStat(rich?.stats?.[sk])}</div>` + memberBlock("cells", rich?.members, sk);
      tip.innerHTML = `<div class="tip-h">${md.label} · ${hp.ds.g}</div><div class="tip-sub">run ${regime.run.id.slice(0, 8)} · round ${it.round}</div>${body}<button type="button" class="tip-open">open round ${it.round} in Run Analysis →</button>`;
      tip.hidden = false;
      const cr = hp.el.getBoundingClientRect(), mr = $(".chart-main").getBoundingClientRect();
      let left = cr.right - mr.left + 12; if (left + tip.offsetWidth > mr.width) left = cr.left - mr.left - tip.offsetWidth - 12;
      let top = clamp(cr.top - mr.top + cr.height / 2 - tip.offsetHeight / 2, 4, Math.max(4, mr.height - tip.offsetHeight - 4));
      tip.style.left = Math.max(4, left) + "px"; tip.style.top = top + "px";
      const ob = tip.querySelector(".tip-open");
      if (ob) ob.onclick = (ev) => { ev.stopPropagation(); tip.hidden = true; CTX.go("run", { run: regime.run.id, round: it.round, split: g.diff ? "train" : g.conds[0] }); };
    });
  }

  renderView();
}
