// Chart + control primitives, ported from skill-eval's app.css/app.js and made self-contained (every
// control takes an explicit onChange — there is no global redraw). Used by the History iteration chart,
// the Run-Analysis scatter, and anywhere a dropdown/segmented-toggle is needed. Zero deps.

import { esc } from "./util.js";

// Stable categorical palette + marker shapes (reused across scatter/history so a series looks the same).
export const PALETTE = ["#3b82f6", "#a855f7", "#14b8a6", "#ec4899", "#eab308", "#f97316", "#22c55e", "#f59e0b"];
export const SHAPES = ["circle", "square", "triangle", "diamond", "plus", "down-triangle"];
export const colorAt = (i) => PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length];
export const shapeAt = (i) => SHAPES[((i % SHAPES.length) + SHAPES.length) % SHAPES.length];

// Fixed per-model identity: each known Claude family keeps ONE colour+shape everywhere (History
// series, Comparison series filter, legend swatches), so the same model reads the same across pages
// and adding a new model to config never reshuffles the others' colours. Models outside the known
// families fall back to the caller's index into PALETTE/SHAPES.
const MODEL_STYLES = [
  { match: "fable",  color: "#eab308", shape: "diamond" },
  { match: "opus",   color: "#a855f7", shape: "square" },
  { match: "sonnet", color: "#3b82f6", shape: "circle" },
  { match: "haiku",  color: "#14b8a6", shape: "triangle" },
];
export function modelStyle(model, i = 0) {
  const s = String(model || "").toLowerCase();
  const m = MODEL_STYLES.find((x) => s.includes(x.match));
  return m ? { color: m.color, shape: m.shape } : { color: colorAt(i), shape: shapeAt(i) };
}

// A filled marker of the given shape, centred at (cx,cy) with ~r radius. `attrs` carries fill/stroke.
export function markerShape(shape, cx, cy, r, attrs = "") {
  const f = (v) => v.toFixed(1);
  if (shape === "square") return `<rect x="${f(cx - r)}" y="${f(cy - r)}" width="${f(2 * r)}" height="${f(2 * r)}" ${attrs}/>`;
  if (shape === "diamond") { const d = r * 1.3; return `<polygon points="${f(cx)},${f(cy - d)} ${f(cx + d)},${f(cy)} ${f(cx)},${f(cy + d)} ${f(cx - d)},${f(cy)}" ${attrs}/>`; }
  if (shape === "triangle") { const h = r * 1.3; return `<polygon points="${f(cx)},${f(cy - h)} ${f(cx + h)},${f(cy + h * 0.85)} ${f(cx - h)},${f(cy + h * 0.85)}" ${attrs}/>`; }
  if (shape === "down-triangle") { const h = r * 1.3; return `<polygon points="${f(cx)},${f(cy + h)} ${f(cx + h)},${f(cy - h * 0.85)} ${f(cx - h)},${f(cy - h * 0.85)}" ${attrs}/>`; }
  if (shape === "plus") { const a = r * 1.3, b = r * 0.45; return `<g ${attrs}><rect x="${f(cx - b)}" y="${f(cy - a)}" width="${f(2 * b)}" height="${f(2 * a)}"/><rect x="${f(cx - a)}" y="${f(cy - b)}" width="${f(2 * a)}" height="${f(2 * b)}"/></g>`; }
  return `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r)}" ${attrs}/>`;
}

// A horizontal zigzag line (\/\/\/) — a distinct texture for a flat reference series (e.g. the seed baseline).
export function zigzagLine(x1, x2, y, color, { amp = 3, per = 10, width = 1.7, opacity = 0.95 } = {}) {
  const pts = [];
  let k = 0;
  for (let x = x1; x <= x2 + 0.01; x += per / 2, k++) pts.push(`${x.toFixed(1)},${(k % 2 === 0 ? y - amp : y + amp).toFixed(1)}`);
  return `<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="${width}" opacity="${opacity}"/>`;
}

// ── axis ticks ────────────────────────────────────────────────────────────────
export function niceNum(range, round) {
  const exp = Math.floor(Math.log10(range));
  const f = range / 10 ** exp;
  const nf = round ? (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) : (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10);
  return nf * 10 ** exp;
}
export function niceTicks(min, max, count) {
  const range = niceNum(max - min || 1, false);
  const step = niceNum(range / (count - 1), true);
  const niceMin = Math.floor(min / step) * step;
  const niceMax = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = niceMin; v <= niceMax + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
  return ticks;
}

// ── stats ─────────────────────────────────────────────────────────────────────
export function pctile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
export function computeStats(vals) {
  const s = vals.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  const n = s.length;
  if (!n) return null;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { mean, sd, min: s[0], max: s[n - 1], median: pctile(s, 0.5), q1: pctile(s, 0.25), q3: pctile(s, 0.75), n };
}
export const STAT_KEYS = ["mean", "median", "min", "max", "q1", "q3"];
export function diffStats(a, b) {
  if (!a || !b) return null;
  const o = {};
  for (const k of STAT_KEYS) o[k] = a[k] != null && b[k] != null ? a[k] - b[k] : null;
  return o;
}
// Which of n sorted positions determine a given stat (highlight in tooltips). null = all (mean).
export function statUsedPositions(sk, n) {
  if (!n) return new Set();
  if (sk === "min") return new Set([0]);
  if (sk === "max") return new Set([n - 1]);
  const p = sk === "median" ? 0.5 : sk === "q1" ? 0.25 : sk === "q3" ? 0.75 : null;
  if (p == null) return null;
  const idx = (n - 1) * p, lo = Math.floor(idx), hi = Math.ceil(idx);
  return new Set(lo === hi ? [lo] : [lo, hi]);
}

// ── dropdown / segmented toggle controls ───────────────────────────────────────
export function closeAllDropdowns() {
  for (const p of document.querySelectorAll(".dd-panel, .sess-panel, .sp-panel")) p.hidden = true;
  for (const w of document.querySelectorAll(".dd.open, .sess-pick.open, .skill-picker.open")) w.classList.remove("open");
}

// A dropdown (single- or multi-select). Multi keeps its panel open while toggling; single closes on pick.
// groupsDefs: [{ cat?, items:[{key,label,html?}] }] — an item's html (trusted markup, e.g. a marker
// swatch + text) replaces the escaped label in the option row. onChange() fires after every pick.
export function dropdown({ label, multi, groupsDefs, isOn, pick, summarize, onChange }) {
  const wrap = document.createElement("div");
  wrap.className = "dd";
  wrap.innerHTML = `
    ${label ? `<div class="dd-label">${esc(label)}</div>` : ""}
    <button type="button" class="dd-btn"><span class="dd-sum"></span><span class="dd-caret">▾</span></button>
    <div class="dd-panel" hidden></div>`;
  const btn = wrap.querySelector(".dd-btn");
  const panel = wrap.querySelector(".dd-panel");
  const sumEl = wrap.querySelector(".dd-sum");
  const refreshSummary = () => { sumEl.textContent = summarize(); };
  function renderOpts() {
    panel.innerHTML = groupsDefs
      .map((g) =>
        (g.cat ? `<div class="dd-cat">${esc(g.cat)}</div>` : "") +
        g.items.map((o) => `<label class="dd-opt"><input type="${multi ? "checkbox" : "radio"}" ${isOn(o.key) ? "checked" : ""} data-k="${esc(o.key)}"><span>${o.html ?? esc(o.label)}</span></label>`).join("")
      ).join("");
    for (const inp of panel.querySelectorAll("input")) {
      inp.onchange = () => {
        pick(inp.dataset.k);
        refreshSummary();
        if (multi) renderOpts();
        else closeAllDropdowns();
        onChange && onChange();
      };
    }
  }
  panel.onclick = (e) => e.stopPropagation();
  btn.onclick = (e) => {
    e.stopPropagation();
    const willOpen = panel.hidden;
    closeAllDropdowns();
    if (willOpen) { renderOpts(); panel.hidden = false; wrap.classList.add("open"); }
  };
  refreshSummary();
  return wrap;
}

// A compact N-state segmented toggle (all options inline, active highlighted). current() reads live value.
export function segToggle({ label, options, current, pick, onChange }) {
  const wrap = document.createElement("div");
  wrap.className = "dd";
  wrap.innerHTML =
    `${label ? `<div class="dd-label">${esc(label)}</div>` : ""}` +
    `<div class="seg">${options.map((o) => `<button type="button" class="seg-btn" data-k="${esc(o.key)}"><span class="seg-lbl">${esc(o.label)}</span></button>`).join("")}</div>`;
  const sync = () => { for (const b of wrap.querySelectorAll(".seg-btn")) b.classList.toggle("active", b.dataset.k === current()); };
  for (const b of wrap.querySelectorAll(".seg-btn")) b.onclick = () => { pick(b.dataset.k); sync(); onChange && onChange(); };
  sync();
  return wrap;
}

// ── geometry clipping for zoomable charts (Liang–Barsky / Sutherland–Hodgman) ──
export function clipSegmentLB(x0, y0, x1, y1, xmin, ymin, xmax, ymax) {
  let t0 = 0, t1 = 1;
  const dx = x1 - x0, dy = y1 - y0;
  const p = [-dx, dx, -dy, dy];
  const q = [x0 - xmin, xmax - x0, y0 - ymin, ymax - y0];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return null; continue; }
    const t = q[i] / p[i];
    if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
    else { if (t < t0) return null; if (t < t1) t1 = t; }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}
export function clipPolylineRuns(pts, b) {
  const runs = [];
  let cur = null;
  for (let k = 0; k < pts.length - 1; k++) {
    const c = clipSegmentLB(pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y, b.xmin, b.ymin, b.xmax, b.ymax);
    if (!c) { cur = null; continue; }
    if (cur && Math.abs(cur[cur.length - 1].x - c[0]) < 0.05 && Math.abs(cur[cur.length - 1].y - c[1]) < 0.05) cur.push({ x: c[2], y: c[3] });
    else { cur = [{ x: c[0], y: c[1] }, { x: c[2], y: c[3] }]; runs.push(cur); }
  }
  return runs;
}
export function clipPolyToBox(poly, b) {
  const edge = (pts, inside, isect) => {
    if (!pts.length) return pts;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i], prev = pts[(i + pts.length - 1) % pts.length];
      const ci = inside(cur), pi = inside(prev);
      if (ci) { if (!pi) out.push(isect(prev, cur)); out.push(cur); }
      else if (pi) out.push(isect(prev, cur));
    }
    return out;
  };
  let p = poly;
  p = edge(p, (q) => q.x >= b.xmin, (a, c) => ({ x: b.xmin, y: a.y + (b.xmin - a.x) / (c.x - a.x) * (c.y - a.y) }));
  p = edge(p, (q) => q.x <= b.xmax, (a, c) => ({ x: b.xmax, y: a.y + (b.xmax - a.x) / (c.x - a.x) * (c.y - a.y) }));
  p = edge(p, (q) => q.y >= b.ymin, (a, c) => ({ x: a.x + (b.ymin - a.y) / (c.y - a.y) * (c.x - a.x), y: b.ymin }));
  p = edge(p, (q) => q.y <= b.ymax, (a, c) => ({ x: a.x + (b.ymax - a.y) / (c.y - a.y) * (c.x - a.x), y: b.ymax }));
  return p;
}

// Andrew's monotone-chain convex hull over screen-space points (for scatter cluster overlays).
export function convexHull(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const n = pts.length;
  if (n < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = n - 1; i >= 0; i--) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) upper.pop(); upper.push(pts[i]); }
  lower.pop(); upper.pop();
  const hull = lower.concat(upper);
  return hull.length ? hull : pts.slice(0, 2);
}
