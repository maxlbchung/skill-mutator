// The mutator dashboard controller: shared state, the nav (skill picker · page links · run picker ·
// live toggle · clock), the hash router, and the ~1.5s live poll. Four pages live in pages/*.js; each
// exports render(root, ctx) and an optional `live` flag (auto re-render on poll). Pages never import
// each other — cross-page navigation goes through ctx.go() (the hash router).

import { $, el, api, apiPost, parseHash, buildHash, go as goHash, fmtWhen } from "./lib/util.js";
import { dropdown, closeAllDropdowns } from "./lib/charts.js";
import * as home from "./pages/home.js";
import * as dashboard from "./pages/dashboard.js";
import * as run from "./pages/run.js";
import * as comparison from "./pages/comparison.js";
import * as lineage from "./pages/lineage.js";
import * as history from "./pages/history.js";

const PAGES = { home, dashboard, run, comparison, lineage, history };
const PAGE_LABEL = { home: "Home", dashboard: "Dashboard", run: "Round Analysis", comparison: "Comparison", lineage: "Lineage", history: "History" };
// Home is a separate, header-less landing page reached via the top-left title button — so it's NOT a nav
// link. The nav (and its pickers/links) is hidden entirely while on Home (see `no-nav` body class).
const NAV_ORDER = ["dashboard", "run", "comparison", "lineage", "history"];

const store = {
  cfg: null,
  stores: [],     // discovered mutator.db files [{ path, label, runs, running, active }]
  skills: [],     // [{ name, runs, description, ... }]
  runs: [],       // all enriched runs (newest first)
  launches: [],
  skill: null,    // selected skill name
  runId: null,    // selected run id (global context)
  run: null,      // current run detail { run, attempts }
  page: "home",
  params: {},
  live: true,
  _reopen: null,  // active-drawer recompute fn (refreshed on live poll)
};
let _pollN = 0;
let _navSig = ""; // signature of the data the nav reflects — so the poll only rebuilds nav when it changes

// ── data loading ───────────────────────────────────────────────────────────────
async function ensureCfg() {
  if (!store.cfg) store.cfg = await api("/api/config");
}
async function refreshRuns() {
  const [skills, runs, launches] = await Promise.all([
    api("/api/skills").catch(() => []),
    api("/api/runs").catch(() => []),
    api("/api/launches").catch(() => []),
  ]);
  store.skills = skills;
  store.runs = runs;
  store.launches = launches;
}
async function loadRun(id) {
  if (!id) { store.run = null; return; }
  try { store.run = await api(`/api/run/${id}`); }
  catch { store.run = null; }
}

// ── stores (switchable mutator.db / data-dirs) ──────────────────────────────────
async function refreshStores() {
  try { store.stores = await api("/api/stores"); } catch { store.stores = []; }
}

// Nudge the user when the running server is older than the code on disk (live edits need a restart). The
// banner is server-reported (mtime-based), so it only lights up once they've restarted into code that
// carries this check — which is exactly the point (it catches every subsequent stale edit).
async function checkHealth() {
  const banner = $("#stale-banner");
  if (!banner) return;
  try { const h = await api("/api/health"); banner.hidden = !h?.stale; }
  catch { /* leave the banner as-is on a transient error */ }
}

// The banner's "Restart server" button: POST /api/restart (the server respawns itself detached on the
// same port and exits), then poll health until a NEW process answers (startedAt changed) and reload.
// A refusal (a run is in progress) or a server that never comes back surfaces inline in the banner.
function wireStaleRestart() {
  const btn = $("#stale-restart");
  if (!btn) return;
  const msg = $("#stale-msg");
  const reset = (text) => { if (msg) msg.textContent = text || ""; btn.disabled = false; btn.textContent = "Restart server"; };
  btn.addEventListener("click", async () => {
    btn.disabled = true; btn.textContent = "Restarting…"; if (msg) msg.textContent = "";
    let before = null;
    try { before = (await api("/api/health"))?.startedAt || null; } catch {}
    let res;
    try { res = await apiPost("/api/restart", {}); }
    catch (e) {
      // A 404 means the RUNNING server predates /api/restart (this SPA is served fresh from disk, the
      // server is not) — the one case the button can't fix itself: it needs one final manual restart.
      const s = String(e?.message || e);
      return reset(/HTTP 404/.test(s)
        ? "this server predates the restart button — restart it manually once (stop run.mjs --serve, start it again); the button works from then on"
        : s);
    }
    if (!res?.ok) return reset(res?.error || "restart refused");
    const t0 = Date.now();
    const pollBack = async () => {
      try {
        const h = await api("/api/health");
        if (h?.startedAt && h.startedAt !== before) { location.reload(); return; }
      } catch { /* still down — keep waiting */ }
      if (Date.now() - t0 < 15000) setTimeout(pollBack, 500);
      else reset("server didn't come back — restart it manually");
    };
    setTimeout(pollBack, 800);
  });
}
// On boot: if the served store has no running run but another store does, jump to it — so a run started
// in a different --data-dir shows up automatically.
async function autoSwitchToRunning() {
  const active = store.stores.find((s) => s.active);
  if (active && active.running === 0) {
    const withRun = store.stores.find((s) => s.running > 0);
    if (withRun) { try { await apiPost("/api/store", { path: withRun.path }); await refreshStores(); } catch {} }
  }
}
async function setStore(path) {
  closeAllDropdowns();
  try { await apiPost("/api/store", { path }); } catch {}
  store.skill = null; store.runId = null; store.run = null; // a different store has different skills/runs
  await refreshStores();
  navTo(store.page, {}); // params (run/round) referred to the old store
}

// Make the (skill, runId) selection consistent with the loaded data.
function applySelection() {
  // A run param pins the skill to that run's skill.
  if (store.params.run) {
    const r = store.runs.find((x) => x.id === store.params.run);
    if (r) { store.skill = r.skill_name; store.runId = r.id; }
  }
  const skillNames = store.skills.map((s) => s.name);
  if (!store.skill || !skillNames.includes(store.skill)) store.skill = skillNames[0] || null;
  const runsForSkill = store.runs.filter((r) => r.skill_name === store.skill);
  if (!runsForSkill.find((r) => r.id === store.runId)) store.runId = runsForSkill[0]?.id || null;
}

function runsForSkill() {
  return store.runs.filter((r) => r.skill_name === store.skill);
}

// ── nav ──────────────────────────────────────────────────────────────────────
function paintNav() {
  // page links
  const links = $("#nav-links");
  links.innerHTML = "";
  for (const key of NAV_ORDER) {
    links.append(el("button", {
      class: `nav-btn ${store.page === key ? "active" : ""}`,
      onclick: () => navTo(key, navParams(key)),
    }, PAGE_LABEL[key]));
  }

  // store picker (left) — only when more than one mutator.db is around
  const stp = $("#store-picker");
  stp.innerHTML = "";
  if (store.stores.length > 1) {
    const active = store.stores.find((s) => s.active) || store.stores[0];
    stp.append(dropdown({
      label: null, multi: false,
      groupsDefs: [{ items: store.stores.map((s) => ({ key: s.path, label: `${s.label}  ·  ${s.runs} run${s.runs === 1 ? "" : "s"}${s.running ? "  ● running" : ""}` })) }],
      isOn: (k) => active.path === k,
      pick: (k) => setStore(k),
      summarize: () => `📁 ${active.label}${active.running ? " ●" : ""}`,
      onChange: () => {},
    }));
  }

  // skill picker (left)
  const sp = $("#skill-picker");
  sp.innerHTML = "";
  if (!store.skills.length) sp.append(el("span", { class: "sp-empty" }, "no skills yet"));
  else sp.append(dropdown({
    label: null,
    multi: false,
    groupsDefs: [{ items: store.skills.map((s) => ({ key: s.name, label: `${s.name}  ·  ${s.runCount} run${s.runCount === 1 ? "" : "s"}` })) }],
    isOn: (k) => store.skill === k,
    pick: (k) => setSkill(k),
    summarize: () => store.skill || "select skill",
    onChange: () => {},
  }));

  // run picker (right)
  const rp = $("#run-picker");
  rp.innerHTML = "";
  const rs = runsForSkill();
  if (!rs.length) rp.append(el("span", { class: "sp-empty" }, "no runs"));
  else rp.append(dropdown({
    label: null,
    multi: false,
    groupsDefs: [{ items: rs.map((r) => ({ key: r.id, label: runLabel(r) })) }],
    isOn: (k) => store.runId === k,
    pick: (k) => setRun(k),
    summarize: () => { const r = rs.find((x) => x.id === store.runId); return r ? fmtWhen(r.created_at) : "select run"; },
    onChange: () => {},
  }));

  _navSig = navSignature();
}

// A signature of everything the nav reflects; the poll rebuilds the nav ONLY when this changes (and
// never while a dropdown is open) — so live ticks don't flicker the pickers or fight a selection.
function navSignature() {
  return [
    store.skills.map((s) => s.name).join("|"),
    store.runs.map((r) => `${r.id}:${r.status}:${r.rounds_total}:${r.name ?? ""}`).join("|"),
    store.stores.map((s) => `${s.label}:${s.running}`).join("|"),
    store.skill, store.runId,
  ].join("##");
}
function paintNavIfChanged() {
  if (document.querySelector(".dd.open")) return;
  if (navSignature() === _navSig) return;
  paintNav();
}

function runLabel(r) {
  const when = r.created_at ? fmtWhen(r.created_at) : "—";
  const score = r.champion ? `comp ${Number(r.champion.composite).toFixed(3)}` : "—";
  // The user-given name (runs.display_name) leads when set, so a named run is findable in the picker.
  return `${r.name ? r.name + " · " : ""}${when} · ${r.rounds_total} round${r.rounds_total === 1 ? "" : "s"} · ${score}`;
}

// Params to carry when clicking a top nav link (keep run context where the page uses it — History,
// like the others, always shows the selected run).
function navParams(page) {
  if (page === "run") return { run: store.runId, round: store.params.round, split: store.params.split };
  if (["lineage", "dashboard", "comparison", "history"].includes(page)) return { run: store.runId };
  return {};
}

// Navigate AND always render. Setting location.hash to its current value does NOT fire `hashchange`,
// so a same-page selection (e.g. switching skill while on #home) would never re-render — call route()
// directly in that case. Used for every in-app navigation (pickers, page links, ctx.go).
function navTo(page, params = {}) {
  const target = buildHash(page, params);
  if (location.hash === target) route();
  else location.hash = target; // fires hashchange -> route
}

function setSkill(name) {
  store.skill = name;
  const rs = runsForSkill();
  store.runId = rs[0]?.id || null;
  closeAllDropdowns();
  navTo(store.page, navParams(store.page));
}
function setRun(id) {
  store.runId = id;
  closeAllDropdowns();
  navTo(store.page, { ...navParams(store.page), run: id });
}

// ── drawer (shared) ────────────────────────────────────────────────────────────
function openDrawer(nodes, reopen = null) {
  const body = $("#drawer-body");
  body.innerHTML = "";
  for (const n of (Array.isArray(nodes) ? nodes : [nodes])) if (n) body.append(n);
  $("#drawer").classList.add("open");
  $("#drawer-bg").classList.add("open");
  store._reopen = reopen;
}
function closeDrawer() {
  store._reopen = null;
  $("#drawer").classList.remove("open");
  $("#drawer-bg").classList.remove("open");
}

// ── render ───────────────────────────────────────────────────────────────────
function makeCtx() {
  return {
    store,
    params: store.params,
    go: navTo,
    setSkill,
    setRun,
    openDrawer,
    closeDrawer,
    reloadRun: async () => { await loadRun(store.runId); },
    reload: async () => { await refreshRuns(); applySelection(); await loadRun(store.runId); paintNav(); await paintPage(); },
  };
}

async function paintPage() {
  const root = $("#page-root");
  const page = PAGES[store.page] || PAGES.home;
  try {
    await page.render(root, makeCtx());
  } catch (err) {
    root.innerHTML = "";
    root.append(el("div", { class: "empty" }, `page error: ${err?.message || err}`));
    console.error(err);
  }
}

async function route() {
  const { page, params } = parseHash();
  store.page = page in PAGES ? page : "home";
  store.params = params;
  // Home is a full, header-less page; every other page keeps the nav. Toggle it before rendering so the
  // header never flashes on the way to Home.
  document.body.classList.toggle("no-nav", store.page === "home");
  if (params.skill) store.skill = params.skill;
  if (params.run) store.runId = params.run;

  await ensureCfg();
  await refreshRuns();
  applySelection();
  if (store.runId && ["dashboard", "run", "comparison", "lineage"].includes(store.page)) await loadRun(store.runId);
  paintNav();
  updateNavH(); // the nav's visibility just changed (Home hides it) — refresh --nav-h for chart-layout
  await paintPage();
}

// ── live poll ──────────────────────────────────────────────────────────────────
// The live poll ONLY refreshes data + updates the current page's dynamic regions IN PLACE (page.tick).
// It never calls the full page render or rebuilds the nav from scratch — those belong to user-driven
// navigation (route), so live updates can't reset scroll or fight a selection. Pages without a tick()
// are static snapshots: the poll leaves them (and any scroll/interaction) completely alone.
async function poll() {
  if (!store.live) return;
  await refreshRuns();
  if (++_pollN % 6 === 0) await refreshStores(); // keep the store picker / running-dot fresh (~9s)
  if (_pollN % 10 === 0) checkHealth(); // ~15s: surface a stale server (edited-but-not-restarted) banner
  applySelection();
  paintNavIfChanged(); // only when the run set / statuses actually changed, never mid-dropdown
  const page = PAGES[store.page];
  if (page?.tick) {
    if (store.runId) await loadRun(store.runId);
    try { page.tick(makeCtx()); } catch (e) { console.error(e); }
    // refresh an open drawer only while the run is still RUNNING (preserve its scroll position)
    if (store._reopen && store.run?.run?.status === "running") {
      const body = $("#drawer-body"); const ds = body ? body.scrollTop : 0;
      try { store._reopen(); } catch {}
      const b2 = $("#drawer-body"); if (b2) b2.scrollTop = ds;
    }
  }
}

// The History page's chart-layout is fixed below the nav (top: var(--nav-h)); keep the var in sync with
// the nav's real height, treating a hidden nav (Home) as 0 so nothing is pushed down on the header-less page.
function updateNavH() {
  const nav = document.querySelector("nav");
  const h = nav && !document.body.classList.contains("no-nav") ? nav.offsetHeight : 0;
  document.documentElement.style.setProperty("--nav-h", (h || 64) + "px");
}

// ── boot ───────────────────────────────────────────────────────────────────────
function boot() {
  // close popups / clear point-selection on any outside click
  document.addEventListener("click", () => {
    closeAllDropdowns();
    const t = $("#chart-tip"); if (t) t.hidden = true;
    document.querySelectorAll(".iter-chart .pt.sel").forEach((e) => e.classList.remove("sel"));
  });

  $("#drawer-x").addEventListener("click", closeDrawer);
  $("#drawer-bg").addEventListener("click", closeDrawer);

  // The top-left title is the way back to the header-less Home (skills & runs).
  $("#nav-home").addEventListener("click", () => navTo("home"));

  const liveToggle = $("#live-toggle");
  liveToggle.checked = store.live;
  liveToggle.addEventListener("change", (e) => { store.live = e.target.checked; });

  updateNavH();
  window.addEventListener("resize", updateNavH);

  window.addEventListener("hashchange", route);
  if (!location.hash) location.hash = buildHash("home");

  // discover stores + jump to one with a running run before the first render
  refreshStores().then(autoSwitchToRunning).then(route);
  checkHealth(); // flag a stale (edited-but-not-restarted) server as soon as we load
  wireStaleRestart();
  setInterval(poll, 1500);
  setInterval(() => { const c = $("#nav-clock"); if (c) c.textContent = new Date().toLocaleTimeString(); }, 1000);
}

boot();
