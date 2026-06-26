// The mutator dashboard controller: shared state, the nav (skill picker · page links · run picker ·
// live toggle · clock), the hash router, and the ~1.5s live poll. Four pages live in pages/*.js; each
// exports render(root, ctx) and an optional `live` flag (auto re-render on poll). Pages never import
// each other — cross-page navigation goes through ctx.go() (the hash router).

import { $, el, api, apiPost, parseHash, buildHash, go as goHash } from "./lib/util.js";
import { dropdown, closeAllDropdowns } from "./lib/charts.js";
import * as home from "./pages/home.js";
import * as run from "./pages/run.js";
import * as lineage from "./pages/lineage.js";
import * as history from "./pages/history.js";

const PAGES = { home, run, lineage, history };
const PAGE_LABEL = { home: "Home", run: "Run Analysis", lineage: "Lineage", history: "History" };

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
  for (const key of ["home", "run", "lineage", "history"]) {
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
    summarize: () => { const r = rs.find((x) => x.id === store.runId); return r ? `run ${r.id.slice(0, 8)} · ${r.status}` : "select run"; },
    onChange: () => {},
  }));

  _navSig = navSignature();
}

// A signature of everything the nav reflects; the poll rebuilds the nav ONLY when this changes (and
// never while a dropdown is open) — so live ticks don't flicker the pickers or fight a selection.
function navSignature() {
  return [
    store.skills.map((s) => s.name).join("|"),
    store.runs.map((r) => `${r.id}:${r.status}:${r.rounds_total}`).join("|"),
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
  const champ = r.champion ? `comp ${Number(r.champion.composite).toFixed(3)}` : "—";
  return `${r.id.slice(0, 8)} · ${r.suite || "?"} · ${r.status} · ${r.rounds_total}rd · ${champ}`;
}

// Params to carry when clicking a top nav link (keep run context where the page uses it).
function navParams(page) {
  if (page === "run") return { run: store.runId, round: store.params.round, split: store.params.split };
  if (page === "lineage") return { run: store.runId };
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
  if (params.skill) store.skill = params.skill;
  if (params.run) store.runId = params.run;

  await ensureCfg();
  await refreshRuns();
  applySelection();
  if (store.runId && ["home", "run", "lineage"].includes(store.page)) await loadRun(store.runId);
  paintNav();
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

  const liveToggle = $("#live-toggle");
  liveToggle.checked = store.live;
  liveToggle.addEventListener("change", (e) => { store.live = e.target.checked; });

  const setNavH = () => document.documentElement.style.setProperty("--nav-h", (document.querySelector("nav")?.offsetHeight || 64) + "px");
  setNavH();
  window.addEventListener("resize", setNavH);

  window.addEventListener("hashchange", route);
  if (!location.hash) location.hash = buildHash("home");

  // discover stores + jump to one with a running run before the first render
  refreshStores().then(autoSwitchToRunning).then(route);
  setInterval(poll, 1500);
  setInterval(() => { const c = $("#nav-clock"); if (c) c.textContent = new Date().toLocaleTimeString(); }, 1000);
}

boot();
