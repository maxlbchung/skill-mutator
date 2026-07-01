// Shared helpers for the mutator dashboard SPA: DOM builders, formatters, the JSON API client, and the
// hash-router primitives. Zero deps. Imported by app.js and every page module (pages never import each
// other or app.js, so there are no cycles — cross-page navigation goes through the hash router).

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// el("div", {class, html, onclick, ...attrs}, ...children) — children may be nodes, strings, arrays, null.
export const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") n.className = v;
    else if (k === "html") n.innerHTML = v;
    else if (k === "dataset") for (const [dk, dv] of Object.entries(v)) n.dataset[dk] = dv;
    else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
};

// SVG element builder (attrs only) — for charts/graphs.
export const svg = (tag, attrs = {}) => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  return n;
};

export const esc = (v) => {
  const d = document.createElement("div");
  d.textContent = v == null ? "" : String(v);
  return d.innerHTML;
};

// ── formatters ────────────────────────────────────────────────────────────────
export const f4 = (x) => (x == null || !Number.isFinite(Number(x)) ? "—" : Number(x).toFixed(4));
export const f2 = (x) => (x == null || !Number.isFinite(Number(x)) ? "—" : Number(x).toFixed(2));
export const sd = (x) => (x == null || !Number.isFinite(Number(x)) ? "—" : (x >= 0 ? "+" : "") + Number(x).toFixed(4));
export const sd2 = (x) => (x == null || !Number.isFinite(Number(x)) ? "—" : (x >= 0 ? "+" : "") + Number(x).toFixed(2));
export const pct = (x) => (x == null || !Number.isFinite(Number(x)) ? "—" : (x * 100).toFixed(1) + "%");

export const fmtTokens = (n) => {
  if (n == null || !Number.isFinite(Number(n))) return "–";
  const v = Number(n);
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  return v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(v);
};
export const fmtUsd = (d) => (d == null ? "–" : d >= 1 ? "$" + d.toFixed(2) : "$" + d.toFixed(4));
export const fmtElapsed = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
};
export const shortModel = (m) => {
  if (!m) return "?";
  const s = m.toLowerCase();
  if (s.includes("opus")) return "Opus";
  if (s.includes("sonnet")) return "Sonnet";
  if (s.includes("haiku")) return "Haiku";
  if (s.includes("fable")) return "Fable";
  return m;
};
export const shortHash = (h, n = 10) => (h ? h.slice(0, n) : "—");
export const scoreColor = (v) => (v == null ? "var(--dim)" : v >= 0.8 ? "var(--pass)" : v >= 0.5 ? "var(--control)" : "var(--fail)");

// Internal rounds are 0-based (round 0 = seed genome); the UI shows them 1-based (seed = round 1) so the
// numbering never starts at zero. Display-only — navigation, lookups, and the DB all stay 0-based, so this
// is applied ONLY when rendering a round number to the user. The standalone baseline (no-skill) sits before
// round 1 and is not a round at all.
export const dispRound = (r) => Number(r) + 1;

// A capsule on/off switch with a sliding handle (used for the launcher's sandbox / baseline / artifacts
// toggles). Returns the element; read its state with `.isOn()`. onChange(checked) fires on each toggle.
export function switchToggle({ checked = false, onChange } = {}) {
  let on = !!checked;
  const sw = el("button", { type: "button", class: `switch${on ? " on" : ""}`, role: "switch", "aria-checked": String(on) }, el("span", { class: "switch-knob" }));
  sw.addEventListener("click", () => {
    on = !on;
    sw.classList.toggle("on", on);
    sw.setAttribute("aria-checked", String(on));
    onChange?.(on);
  });
  sw.isOn = () => on;
  return sw;
}

export function fmtWhen(iso) {
  if (!iso) return "—";
  return iso.slice(0, 16).replace("T", " ");
}
export function prettyDate(d) {
  const [y, mo, day] = d.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[mo - 1]} ${day}, ${y}`;
}

// ── cost (weighted tokens → $, mirrors scripts/eval/cost.js) ───────────────────
export function rowCost(r, pricing) {
  if (!pricing) return null;
  const w = pricing.weights || {};
  const rate = (pricing.inputPerMTok || {})[r.model];
  if (rate == null) return null;
  const weighted =
    (r.input_tokens || 0) * (w.input ?? 1) +
    (r.cache_creation_tokens || 0) * (w.cacheCreation ?? 1) +
    (r.cache_read_tokens || 0) * (w.cacheRead ?? 1) +
    (r.output_tokens || 0) * (w.output ?? 1);
  return (weighted * rate) / 1e6;
}

// ── API client ──────────────────────────────────────────────────────────────
export async function api(url, opts) {
  const r = await fetch(url, { cache: "no-store", ...opts });
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json())?.error || ""; } catch {}
    throw new Error(`HTTP ${r.status}${detail ? " — " + detail : ""}`);
  }
  return r.json();
}
export function apiPost(url, body) {
  return api(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
}

// ── hash router ───────────────────────────────────────────────────────────────
// Hash form:  #<page>?k=v&k2=v2   e.g.  #run?run=abc&round=3&split=train
export function parseHash() {
  const h = location.hash.replace(/^#/, "");
  const [page, qs] = h.split("?");
  const params = {};
  if (qs) for (const [k, v] of new URLSearchParams(qs)) params[k] = v;
  return { page: page || "home", params };
}
export function buildHash(page, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== "")).toString();
  return `#${page}${qs ? "?" + qs : ""}`;
}
export function go(page, params = {}) {
  location.hash = buildHash(page, params);
}
