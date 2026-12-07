// Metric scatter — a faithful port of skill-eval's scatter, generalized, rendered into the History-style
// chart layout: the plot fills hosts.graph, every control renders as side-cards into hosts.side (the
// settings panel on the right), and the caption line goes to hosts.caption. One point per cell; pick any
// metric for each axis; subset by SERIES (e.g. model) and toggle GROUPS (e.g. round) on/off; zoom
// Dynamic (fit) / Constant (freeze frame); and overlay CLUSTERS (off / group / series / both) drawn as
// convex-hull outlines + centroid X marks. Rich hover tooltips for both points and centroids.
//
// renderScatter({ graph, side, caption? }, {
//   points:   [{ group, series, label, sub, cluster?, vals: { metricKey: number } }],
//   metrics:  [{ key, label, cat?, fmt?(v) }],
//   seriesDefs: [{ key, label, color }],   // e.g. one per model; the "show" filter + cluster colours
//   groupOrder: [groupKey…],               // stable order → stable colour/shape
//   groupLabel: "round",
//   groupColors: { groupKey: color },      // optional per-group colour override (e.g. baseline → gray)
//   seriesLabel: "model",                  // label on the "show" filter toggle
//   initial:  { x, y },
// })
// A point's `cluster` (when set) is the coarser identity the GROUP-facet clustering keys off, letting
// several distinct groups (e.g. the same round across splits) collapse into one group-cluster. Defaults
// to `group` when absent — colour/shape/legend still come from `group`.

import { el, esc } from "./util.js";
import { dropdown, segToggle, markerShape, niceTicks, convexHull, colorAt, shapeAt } from "./charts.js";

const state = { x: null, y: null, series: "both", hidden: new Set(), zoom: "fit", frozenFrame: null, lastFrame: null, cluster: "off" };
const ZOOMS = [{ key: "fit", label: "Dynamic" }, { key: "full", label: "Constant" }];

export function renderScatter(hosts, cfg) {
  const { metrics, initial } = cfg;
  if (!state.x || !metrics.some((m) => m.key === state.x)) state.x = initial?.x || metrics[0].key;
  if (!state.y || !metrics.some((m) => m.key === state.y)) state.y = initial?.y || (metrics[1]?.key ?? metrics[0].key);
  if (state.series !== "both" && !cfg.seriesDefs.some((s) => s.key === state.series)) state.series = "both";

  hosts.graph.innerHTML = "";
  const cap = hosts.caption || el("div", {});
  const area = el("div", { class: "scatter-area fill" });
  const tip = el("div", { class: "chart-tip", hidden: "" });
  hosts.graph.append(area, tip);

  const ctlRow = el("div", { class: "scatter-ctl-row" });
  // The groups show/hide legend card is optional (groupLegend: false) — a host page whose own controls
  // already decide which groups are plotted (e.g. Comparison's rounds dropdown) doesn't get a second one.
  const groupsCell = cfg.groupLegend === false ? null : el("div", { class: "scatter-models-cell" },
    el("div", { class: "side-card-h scatter-models-h" }, `${cfg.groupLabel}s `, el("span", { class: "hd-note" }, "click to show/hide")),
    el("div", { class: "leg-list scatter-legend" }));
  const analysis = el("div", { class: "scatter-analysis" });
  const clusterLeg = el("div", { class: "cluster-leg" });

  hosts.side.innerHTML = "";
  hosts.side.append(...[
    el("div", { class: "side-card" }, el("div", { class: "side-card-h" }, "visualize"), ctlRow),
    groupsCell ? el("div", { class: "side-card" }, groupsCell) : null,
    el("div", { class: "side-card" }, el("div", { class: "side-card-h" }, "analysis"), analysis, clusterLeg),
  ].filter(Boolean));

  const metricGroups = groupMetrics(metrics);
  const metricLabel = (k) => metrics.find((m) => m.key === k)?.label ?? k;
  const draw = () => drawScatter({ cfg, area, cap, tip, legendBox: groupsCell?.querySelector(".scatter-legend") ?? null, clusterLeg });

  ctlRow.append(
    dropdown({ label: "x axis", multi: false, groupsDefs: metricGroups, isOn: (k) => state.x === k, pick: (k) => { state.x = k; }, summarize: () => metricLabel(state.x), onChange: draw }),
    dropdown({ label: "y axis", multi: false, groupsDefs: metricGroups, isOn: (k) => state.y === k, pick: (k) => { state.y = k; }, summarize: () => metricLabel(state.y), onChange: draw }));
  // The series filter only earns its row when there is more than one series to filter between.
  if (cfg.seriesDefs.length > 1) {
    const seriesOpts = [{ key: "both", label: "all" }, ...cfg.seriesDefs.map((s) => ({ key: s.key, label: s.label }))];
    ctlRow.append(segToggle({ label: cfg.seriesLabel || "show", options: seriesOpts, current: () => state.series, pick: (k) => { state.series = k; }, onChange: draw }));
  }
  analysis.append(
    segToggle({ label: "zoom", options: ZOOMS, current: () => state.zoom, pick: (k) => { state.zoom = k; if (k === "full") state.frozenFrame = state.lastFrame; }, onChange: draw }),
    segToggle({ label: "clusters", options: [{ key: "off", label: "Off" }, { key: "group", label: cap1(cfg.groupLabel) }, { key: "series", label: "Series" }, { key: "both", label: "Both" }], current: () => state.cluster, pick: (k) => { state.cluster = k; }, onChange: draw }));

  draw();
}

const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function groupMetrics(metrics) {
  const cats = [...new Set(metrics.map((m) => m.cat || ""))];
  if (cats.length === 1 && cats[0] === "") return [{ items: metrics.map((m) => ({ key: m.key, label: m.label })) }];
  return cats.map((cat) => ({ cat: cat || undefined, items: metrics.filter((m) => (m.cat || "") === cat).map((m) => ({ key: m.key, label: m.label })) }));
}
function fmtVal(metrics, key, v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const m = metrics.find((x) => x.key === key);
  if (m?.fmt) return m.fmt(v);
  return Math.abs(v) >= 1000 ? (v / 1000).toFixed(1) + "k" : Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function drawScatter({ cfg, area, cap, tip, legendBox, clusterLeg }) {
  const { points, metrics, seriesDefs, groupOrder } = cfg;
  if (tip) tip.hidden = true;
  const groupStyle = (g) => { const i = Math.max(0, groupOrder.indexOf(g)); return { color: (cfg.groupColors || {})[g] || colorAt(i), shape: shapeAt(i) }; };
  const seriesColor = (s) => seriesDefs.find((d) => d.key === s)?.color || "#94a3b8";
  const xDef = metrics.find((m) => m.key === state.x), yDef = metrics.find((m) => m.key === state.y);

  const allPts = points
    .map((p) => ({ x: p.vals[state.x], y: p.vals[state.y], group: p.group, series: p.series, cluster: p.cluster, label: p.label, sub: p.sub, vals: p.vals }))
    .filter((p) => p.x != null && Number.isFinite(p.x) && p.y != null && Number.isFinite(p.y));
  const setEmpty = (msg) => { area.innerHTML = `<div class="empty">${msg}</div>`; if (legendBox) legendBox.innerHTML = ""; if (clusterLeg) clusterLeg.innerHTML = ""; if (cap) cap.textContent = ""; };
  if (!allPts.length) return setEmpty("No cells have both metrics for this selection.");

  const present = groupOrder.filter((g) => allPts.some((p) => p.group === g));
  renderGroupLegend(legendBox, present, groupStyle, () => drawScatter({ cfg, area, cap, tip, legendBox, clusterLeg }));

  // With no legend there is no way to unhide, so hidden state must not apply (the host page's own
  // controls decide what is plotted).
  const framePts = cfg.groupLegend === false ? allPts : allPts.filter((p) => !state.hidden.has(p.group));
  if (!framePts.length) { area.innerHTML = `<div class="empty">No ${cfg.groupLabel}s selected.</div>`; if (clusterLeg) clusterLeg.innerHTML = ""; if (cap) cap.textContent = ""; return; }
  const pts = framePts.filter((p) => state.series === "both" || p.series === state.series);

  let xMin, xMax, yMin, yMax;
  if (state.zoom === "full" && state.frozenFrame) { ({ xMin, xMax, yMin, yMax } = state.frozenFrame); }
  else {
    const axisPts = pts.length ? pts : framePts;
    xMin = Infinity; xMax = -Infinity; yMin = Infinity; yMax = -Infinity;
    for (const p of axisPts) { xMin = Math.min(xMin, p.x); xMax = Math.max(xMax, p.x); yMin = Math.min(yMin, p.y); yMax = Math.max(yMax, p.y); }
    if (xMin === xMax) { xMin -= 1; xMax += 1; }
    if (yMin === yMax) { yMin -= 1; yMax += 1; }
    state.lastFrame = { xMin, xMax, yMin, yMax };
  }

  // Fill the hosting area (the History-style chart-main); fall back to a sane frame before first layout.
  const arect = area.getBoundingClientRect();
  const W = arect.width > 100 ? Math.round(arect.width) : 560;
  const H = arect.height > 100 ? Math.round(arect.height) : 420;
  const padL = 58, padR = 16, padT = 14, padB = 48;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const xt = niceTicks(xMin, xMax, 5), yt = niceTicks(yMin, yMax, 5);
  const x0 = xt[0], x1 = xt[xt.length - 1], y0 = yt[0], y1 = yt[yt.length - 1];
  const xOf = (v) => padL + ((v - x0) / (x1 - x0)) * plotW;
  const yOf = (v) => padT + plotH - ((v - y0) / (y1 - y0)) * plotH;

  let s = `<svg viewBox="0 0 ${W} ${H}" class="iter-chart" preserveAspectRatio="xMidYMid meet">`;
  for (const t of yt) { const y = yOf(t); s += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="grid"/><text x="${padL - 8}" y="${(y + 4).toFixed(1)}" class="ytick">${fmtVal(metrics, state.y, t)}</text>`; }
  for (const t of xt) { const x = xOf(t); s += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" class="grid"/><text x="${x.toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" class="xtick">${fmtVal(metrics, state.x, t)}</text>`; }
  s += `<text x="${(padL + plotW / 2).toFixed(0)}" y="${H - 6}" class="axis-title">${xDef.label}</text>`;
  s += `<text transform="translate(14 ${(padT + plotH / 2).toFixed(0)}) rotate(-90)" class="axis-title">${yDef.label}</text>`;

  const clusters = state.cluster === "off" ? { hulls: "", centroids: "", meta: [] } : buildClusters(pts, xOf, yOf, { groupStyle, seriesColor, seriesDefs });
  renderClusterLegend(clusterLeg, clusters.meta, cfg);
  s += clusters.hulls;
  pts.forEach((p, i) => { const st = groupStyle(p.group); s += markerShape(st.shape, xOf(p.x), yOf(p.y), 5, `class="dot" data-idx="${i}" fill="${st.color}" fill-opacity="0.72" stroke="${st.color}" stroke-width="1.5"`); });
  s += clusters.centroids;
  s += `</svg>`;
  area.innerHTML = s;
  if (cap) cap.textContent = `${yDef.label} vs ${xDef.label} — ${state.series === "both" ? "all series" : state.series} · ${pts.length} cell${pts.length === 1 ? "" : "s"}`;

  // hover
  const svgEl = area.querySelector("svg");
  if (tip && svgEl) {
    const move = (e) => {
      const cx = e.target.closest?.(".cluster-x");
      const dot = e.target.closest?.(".dot");
      const html = cx && cx.dataset.cidx != null ? centroidTip(clusters.meta[+cx.dataset.cidx], cfg) : dot ? pointTip(pts[+dot.dataset.idx], cfg) : null;
      if (!html) { tip.hidden = true; return; }
      tip.innerHTML = html; tip.hidden = false;
      // Anchor to the element the tip is absolutely positioned against (the graph host), not the plot
      // area — the host may pad the area inward, and the two rects differ by exactly that padding.
      const br = (tip.offsetParent || area).getBoundingClientRect();
      let left = e.clientX - br.left + 14, top = e.clientY - br.top + 14;
      if (left + tip.offsetWidth > br.width) left = e.clientX - br.left - tip.offsetWidth - 14;
      if (top + tip.offsetHeight > br.height) top = e.clientY - br.top - tip.offsetHeight - 14;
      tip.style.left = Math.max(4, left) + "px"; tip.style.top = Math.max(4, top) + "px";
    };
    svgEl.addEventListener("mousemove", move);
    svgEl.addEventListener("mouseleave", () => { tip.hidden = true; });
  }
}

function renderGroupLegend(box, groups, groupStyle, redraw) {
  if (!box) return;
  box.innerHTML = "";
  for (const g of groups) {
    const st = groupStyle(g);
    const off = state.hidden.has(g);
    const btn = el("button", { class: `leg-item leg-toggle${off ? " off" : ""}`, title: `${off ? "show" : "hide"} ${g}` },
      el("span", { class: "leg-mark", html: `<svg width="14" height="14" viewBox="0 0 14 14">${markerShape(st.shape, 7, 7, 4.2, `fill="${st.color}"`)}</svg>` }),
      el("span", {}, g));
    btn.onclick = () => { off ? state.hidden.delete(g) : state.hidden.add(g); redraw(); };
    box.append(btn);
  }
}

function buildClusters(pts, xOf, yOf, { groupStyle, seriesColor, seriesDefs }) {
  const mode = state.cluster;
  const primary = seriesDefs[0]?.key;
  // The group facet clusters on `cluster` when a point supplies it (e.g. round, so a round's splits
  // collapse into one cluster) and falls back to `group` otherwise.
  const gkey = (p) => p.cluster ?? p.group;
  const keyOf = mode === "group" ? gkey : mode === "series" ? (p) => p.series : (p) => `${gkey(p)}|${p.series}`;
  const groups = new Map();
  for (const p of pts) { if (!groups.has(keyOf(p))) groups.set(keyOf(p), []); groups.get(keyOf(p)).push(p); }
  const f = (v) => v.toFixed(1);
  let hulls = "", centroids = "";
  const meta = [];
  for (const members of groups.values()) {
    const sample = members[0];
    const color = mode === "series" ? seriesColor(sample.series) : groupStyle(sample.group).color;
    const dash = mode === "both" && sample.series !== primary ? ` stroke-dasharray="5 4"` : "";
    const hull = convexHull(members.map((p) => ({ x: xOf(p.x), y: yOf(p.y) })));
    if (hull.length >= 3) hulls += `<polygon class="cluster-hull" points="${hull.map((q) => `${f(q.x)},${f(q.y)}`).join(" ")}" fill="${color}" fill-opacity="0.06" stroke="${color}" stroke-width="1.4" stroke-opacity="0.85"${dash}/>`;
    else if (hull.length === 2) hulls += `<line class="cluster-hull" x1="${f(hull[0].x)}" y1="${f(hull[0].y)}" x2="${f(hull[1].x)}" y2="${f(hull[1].y)}" stroke="${color}" stroke-width="1.4" stroke-opacity="0.85"${dash}/>`;
    let mx = 0, my = 0; for (const p of members) { mx += p.x; my += p.y; }
    const meanX = mx / members.length, meanY = my / members.length, sx = xOf(meanX), sy = yOf(meanY), r = 6;
    const x = `<line x1="${f(sx - r)}" y1="${f(sy - r)}" x2="${f(sx + r)}" y2="${f(sy + r)}"/><line x1="${f(sx - r)}" y1="${f(sy + r)}" x2="${f(sx + r)}" y2="${f(sy - r)}"/>`;
    const ci = meta.length;
    meta.push({ mode, color, group: gkey(sample), series: sample.series, count: members.length, meanX, meanY });
    centroids += `<g class="cluster-x" data-cidx="${ci}" stroke-linecap="round"><g stroke="#fff" stroke-width="4.6" stroke-opacity="0.7">${x}</g><g stroke="${color}" stroke-width="2.4">${x}</g><circle cx="${f(sx)}" cy="${f(sy)}" r="9" fill="transparent" stroke="none"/></g>`;
  }
  return { hulls, centroids, meta };
}

function renderClusterLegend(box, meta, cfg) {
  if (!box) return;
  if (!meta || !meta.length) { box.innerHTML = ""; return; }
  const mode = meta[0].mode;
  const primary = cfg.seriesDefs[0]?.key;
  const label = (m) => mode === "group" ? m.group : mode === "series" ? m.series : `${m.group} · ${m.series}`;
  const swatch = (color, dashed) => {
    const dash = dashed ? ` stroke-dasharray="3.5 2.5"` : "";
    return `<svg class="cl-swatch" width="26" height="14" viewBox="0 0 26 14"><line x1="1.5" y1="7" x2="24.5" y2="7" stroke="${color}" stroke-width="1.5" stroke-opacity="0.85"${dash}/><g stroke="${color}" stroke-width="2" stroke-linecap="round"><line x1="8" y1="3.5" x2="16" y2="10.5"/><line x1="8" y1="10.5" x2="16" y2="3.5"/></g></svg>`;
  };
  box.innerHTML = `<div class="cl-leg-list">${meta.map((m) => `<span class="cl-leg-item">${swatch(m.color, mode === "both" && m.series !== primary)}<span>${esc(label(m))}</span></span>`).join("")}</div>`;
}

function pointTip(p, cfg) {
  const head = `<div class="tip-h">${esc(p.label)}</div>${p.sub ? `<div class="tip-sub">${esc(p.sub)}</div>` : ""}`;
  const rows = cfg.metrics.map((d) => {
    const axis = d.key === state.x ? "x" : d.key === state.y ? "y" : "";
    return `<div class="tip-mrow${axis ? " active" : ""}"><span class="tip-mlabel">${d.label}${axis ? ` <em>${axis}</em>` : ""}</span><span class="tip-mval">${fmtVal(cfg.metrics, d.key, p.vals[d.key])}</span></div>`;
  }).join("");
  return head + `<div class="tip-metrics">${rows}</div>`;
}
function centroidTip(m, cfg) {
  if (!m) return "";
  const name = m.mode === "group" ? m.group : m.mode === "series" ? m.series : `${m.group} · ${m.series}`;
  const head = `<div class="tip-h"><span style="color:${m.color};font-weight:700">✕</span> centroid</div><div class="tip-sub">${esc(name)} · mean of ${m.count}</div>`;
  const rows =
    `<div class="tip-mrow active"><span class="tip-mlabel">${cfg.metrics.find((d) => d.key === state.x)?.label} <em>x</em></span><span class="tip-mval">${fmtVal(cfg.metrics, state.x, m.meanX)}</span></div>` +
    `<div class="tip-mrow active"><span class="tip-mlabel">${cfg.metrics.find((d) => d.key === state.y)?.label} <em>y</em></span><span class="tip-mval">${fmtVal(cfg.metrics, state.y, m.meanY)}</span></div>`;
  return head + `<div class="tip-metrics">${rows}</div>`;
}
