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

// HTML-escape for BOTH text content and quoted attribute values (callers interpolate it into
// `data-k="${esc(key)}"` too — the old textContent→innerHTML trick left quotes unescaped, so a value
// with a `"` broke out of the attribute). Pure (no DOM), so it is unit-testable under node.
const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v) => (v == null ? "" : String(v)).replace(/[&<>"']/g, (c) => ESC_MAP[c]);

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
  // Programmatic state change (no user click) — updates the internal state + DOM without firing onChange,
  // so callers can sync one toggle from another without triggering a feedback loop.
  sw.set = (next) => {
    on = !!next;
    sw.classList.toggle("on", on);
    sw.setAttribute("aria-checked", String(on));
  };
  sw.isOn = () => on;
  return sw;
}

// A small "?" help badge that TOGGLES a description popup on click (not hover). The popup is ONE shared
// element on <body> positioned with position:fixed, so a scrolling/overflow ancestor (e.g. the launch
// drawer, which is overflow-y:auto) can never clip it. Clicking the same badge again, clicking anywhere
// off the popup, pressing Escape, or scrolling/resizing closes it. Keyboard-reachable (tabindex +
// Enter/Space). Reused across the whole form via helpIcon(text).
let _helpTip = null, _helpOwner = null, _helpWired = false;
function _closeHelp() {
  if (_helpTip) { _helpTip.classList.remove("show"); _helpTip.style.display = "none"; }
  if (_helpOwner) _helpOwner.setAttribute("aria-expanded", "false");
  _helpOwner = null;
}
function _ensureHelpTip() {
  if (!_helpTip || !_helpTip.isConnected) { _helpTip = el("div", { class: "help-tip" }); document.body.appendChild(_helpTip); }
  if (!_helpWired) {
    // Close on any interaction OUTSIDE the popup and its owning badge (capture phase so it runs before the
    // badge's own click), and on Escape / scroll / resize (a fixed popup would otherwise detach from the
    // moving badge).
    document.addEventListener("mousedown", (e) => {
      if (!_helpOwner) return;
      if (_helpTip.contains(e.target) || _helpOwner.contains(e.target)) return;
      _closeHelp();
    }, true);
    window.addEventListener("keydown", (e) => { if (e.key === "Escape") _closeHelp(); });
    window.addEventListener("resize", _closeHelp);
    window.addEventListener("scroll", _closeHelp, true);
    _helpWired = true;
  }
  return _helpTip;
}
function _openHelp(ic, text) {
  const tip = _ensureHelpTip();
  tip.textContent = text;
  tip.style.display = "block";
  tip.style.visibility = "hidden"; // measure before placing
  const r = ic.getBoundingClientRect();
  const tw = tip.offsetWidth, th = tip.offsetHeight, m = 8;
  let left = Math.max(m, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - m));
  let top = r.bottom + 6;
  if (top + th > window.innerHeight - m) top = r.top - th - 6; // flip above when there's no room below
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.style.visibility = "visible";
  tip.classList.add("show");
  _helpOwner = ic;
  ic.setAttribute("aria-expanded", "true");
}
export function helpIcon(text, { label = "help" } = {}) {
  const ic = el("span", { class: "help-ic", tabindex: "0", role: "button", "aria-label": label, "aria-expanded": "false" }, "?");
  const toggle = (e) => {
    e.preventDefault();
    e.stopPropagation(); // the badge often sits inside a <label>; don't let the click focus/toggle its control
    if (_helpOwner === ic) _closeHelp(); else _openHelp(ic, text);
  };
  ic.addEventListener("click", toggle);
  ic.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") toggle(e);
    else if (e.key === "Escape") _closeHelp();
  });
  return ic;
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
