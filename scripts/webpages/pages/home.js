// Home — the landing / management page. Browse every skill and its runs, start a new mutation run, open
// a run on the Dashboard (the live timeline), or delete a finished run. The nav's skill/run pickers still
// work globally; this page is the fuller browse-and-manage surface. Two viewing modes: "default" (compact
// info rows) and "graphs" (each skill's runs as a grid of side-by-side graph cards, the old History
// grid's panel look — FIXED chart settings by design: mean eval score per round, all models pooled into
// one average, one line per suite split; the History page is the configurable chart). Static render + a
// signature-guarded live refresh so a run that finishes flips from "running" to "complete" without a
// manual reload.

import { $, el, api, apiPost, fmtWhen, shortModel, f4, dispRound } from "../lib/util.js";
import { dropdown } from "../lib/charts.js";
import { runNameEditor } from "../lib/components.js";
import { openLaunchDrawer } from "../lib/launcher.js";

// Signature of everything the page renders (run set + statuses + rounds + names) — the live tick
// re-renders only when this changes, so an idle poll never rebuilds the list (and never resets an
// armed delete button).
function sigOf(ctx) {
  return (ctx.store.runs || []).map((r) => `${r.id}:${r.status}:${r.rounds_total}:${r.name ?? ""}:${r.champion?.composite ?? ""}`).join("|")
    + "##" + (ctx.store.stores || []).map((s) => `${s.label}:${s.runs}:${s.running}:${s.active ? 1 : 0}`).join("|");
}
let _sig = "";
let viewMode = "default"; // "default" (info rows) | "graphs" (info rows + score trajectories)

export async function render(root, ctx) {
  _sig = sigOf(ctx);
  root.innerHTML = "";
  const skills = ctx.store.skills || [];
  const page = el("div", { class: "home-manage" });

  // view-mode toggle (default | graphs) — module state, so it survives navigation within the session
  const seg = el("div", { class: "seg hm-view-seg" },
    ...[["default", "default"], ["graphs", "graphs"]].map(([k, lbl]) =>
      el("button", {
        type: "button",
        class: `seg-btn ${viewMode === k ? "active" : ""}`,
        onclick: () => { if (viewMode !== k) { viewMode = k; render(root, ctx); } },
      }, el("span", { class: "seg-lbl" }, lbl))));

  page.append(el("div", { class: "hm-head" },
    el("div", { class: "hm-head-text" },
      el("div", { class: "hm-brand" }, "skill‑mutator"),
      el("h2", { class: "hm-title" }, "Skills & runs"),
      el("div", { class: "sub" }, "Open a run on the Dashboard, start a new mutation, or delete a finished run.")),
    el("div", { class: "hm-head-actions" },
      storePicker(ctx),
      newDbButton(ctx),
      seg,
      el("button", { class: "btn-primary", onclick: () => openLaunchDrawer(ctx) }, "▶ New run"))));

  if (!skills.length) {
    page.append(el("div", { class: "empty" }, "No skills yet — start a mutation run with ▶ New run."));
    root.append(page);
    return;
  }

  // graphs mode: one /api/history fetch per skill (in parallel) for the per-run trajectory rows,
  // plus a single suite-colour key for the whole page.
  let hist = null;
  if (viewMode === "graphs") {
    hist = {};
    await Promise.all(skills.map(async (s) => {
      try { hist[s.name] = await api(`/api/history/${encodeURIComponent(s.name)}`); } catch { hist[s.name] = null; }
    }));
    page.append(el("div", { class: "hm-graph-legend" },
      ...COND_ORDER.map((c) => el("span", { class: "hm-leg-item" },
        el("span", { class: "hm-leg-sw", style: `background:${COND_COLOR[c]}` }), COND_LABEL[c])),
      el("span", { class: "hm-leg-note" }, "mean eval score · models averaged")));
  }

  const drawers = []; // graphs are drawn after mount so they measure their real width
  for (const s of skills) page.append(skillCard(s, ctx, hist?.[s.name], drawers));
  root.append(page);
  for (const d of drawers) d();
}

// Live refresh: re-render only when the run set / statuses changed (a running run finishing, a new run
// appearing, a delete elsewhere) — keeps the management list current without yanking anything mid-interaction.
export function tick(ctx) {
  const root = $("#page-root");
  if (!root || !root.querySelector(".home-manage")) return;
  if (root.querySelector(".rn-input")) return; // a name / new-db name is being edited — don't yank the input mid-typing
  if (sigOf(ctx) === _sig) return;
  render(root, ctx);
}

// Store picker — which data-dir (mutator.db) the dashboard serves. Home-only by design: switching
// stores swaps the whole browse context, so it belongs on the landing page, not the per-run nav.
// Rendered only when more than one mutator.db was discovered.
function storePicker(ctx) {
  const stores = ctx.store.stores || [];
  if (stores.length < 2) return null;
  const active = stores.find((s) => s.active) || stores[0];
  return el("div", { class: "store-picker", title: "which data-dir (mutator.db) to view" }, dropdown({
    label: null, multi: false,
    groupsDefs: [{ items: stores.map((s) => ({ key: s.path, label: `${s.label}  ·  ${s.runs} run${s.runs === 1 ? "" : "s"}${s.running ? "  ● running" : ""}` })) }],
    isOn: (k) => active.path === k,
    pick: (k) => ctx.setStore(k),
    summarize: () => `📁 ${active.label}${active.running ? " ●" : ""}`,
    onChange: () => {},
  }));
}

// "＋ database" — create a fresh, empty store at data/<name>/ (POST /api/store/create initializes the
// db and switches the served store to it). Two-state control (button ⇄ inline input), no native
// prompt — matching the two-click delete pattern.
function newDbButton(ctx) {
  const wrap = el("span", { class: "hm-newdb" });
  const button = el("button", { class: "btn-ghost sm", title: "create a new database under data/<name>/ and switch to it" }, "＋ database");
  const showForm = () => {
    const input = el("input", { class: "rn-input", placeholder: "database name", spellcheck: "false" });
    const err = el("span", { class: "hm-newdb-err" });
    const collapse = () => { wrap.innerHTML = ""; wrap.append(button); };
    const create = async () => {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      err.textContent = "";
      try {
        const res = await apiPost("/api/store/create", { name });
        if (!res.ok) { err.textContent = "✗ " + (res.error || "failed"); return; }
        await ctx.setStore(res.path); // server already switched — this resets the selection + re-renders
      } catch (e) { err.textContent = "✗ " + (e?.message || e); }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") create();
      else if (e.key === "Escape") collapse();
    });
    wrap.innerHTML = "";
    wrap.append(input,
      el("button", { class: "btn-primary sm", onclick: create }, "Create"),
      el("button", { class: "btn-ghost sm", onclick: collapse }, "Cancel"),
      err);
    input.focus();
  };
  button.onclick = showForm;
  wrap.append(button);
  return wrap;
}

function skillCard(s, ctx, h, drawers) {
  return el("div", { class: "hm-skill" },
    el("div", { class: "hm-skill-head" },
      el("div", { class: "hm-skill-id" },
        el("span", { class: "hm-skill-name" }, s.name),
        s.description ? el("span", { class: "hm-skill-desc" }, s.description) : null),
      el("span", { class: "hm-skill-count" }, `${s.runCount} run${s.runCount === 1 ? "" : "s"}`)),
    viewMode === "graphs"
      ? el("div", { class: "hm-graph-grid" }, ...s.runs.map((r) => runGraphCard(r, ctx, h, drawers)))
      : el("div", { class: "hm-runs" }, ...s.runs.map((r) => runRow(r, ctx))));
}

function runRow(r, ctx) {
  const ms = r.models ? r.models.split(",") : (r.model ? [r.model] : []);
  const champ = r.champion;
  const statusCls = r.status === "complete" ? "complete" : r.status === "running" ? "running" : "";
  const open = () => ctx.go("dashboard", { run: r.id });

  const info = el("div", { class: "hm-run-info", onclick: open, title: "open on the Dashboard" },
    el("span", { class: `hm-run-status ${statusCls}` }, r.status || "—"),
    el("span", { class: "hm-run-when" }, fmtWhen(r.created_at)),
    runNameEditor(ctx, r),
    el("span", { class: "hm-run-cell" }, `${r.suite || "—"}${r.holdout ? " / " + r.holdout : ""}`),
    el("span", { class: "hm-run-cell" }, ms.map(shortModel).join(", ") || "—"),
    el("span", { class: "hm-run-cell" }, `${r.rounds_total ?? "—"} round${r.rounds_total === 1 ? "" : "s"}`),
    champ
      ? el("span", { class: "hm-run-champ" }, `★ round ${dispRound(champ.round)} · comp ${f4(champ.composite)}`)
      : el("span", { class: "hm-run-cell dim" }, "no champion yet"),
    el("span", { class: "mono hm-run-id" }, r.id.slice(0, 10)));

  const actions = el("div", { class: "hm-run-actions" },
    el("button", { class: "btn-ghost sm", onclick: open }, "Open"),
    deleteButton(r, ctx));

  return el("div", { class: `hm-run ${statusCls}` }, info, actions);
}

// ── graphs view ────────────────────────────────────────────────────────────────
// A run's score trajectory under FIXED settings: the mean eval score per round ("average of the models":
// every cell of the round pooled, no per-model split), one line per suite split. Suite colours match the
// History chart. Clicking the graph opens the run on the History page (the configurable chart).
const COND_COLOR = { train: "#22c55e", val: "#a78bfa", test: "#f59e0b" };
const COND_LABEL = { train: "train", val: "validation", test: "test" };
const COND_ORDER = ["train", "val", "test"];

// One graph card per run (the old History grid's panel look): a compact label row, a sub line, and the
// 220px chart. The whole card opens the run on the History page.
function runGraphCard(r, ctx, h, drawers) {
  const rows = (h?.rows || []).filter((x) => x.run_id === r.id);
  const statusCls = r.status === "complete" ? "complete" : r.status === "running" ? "running" : "";
  const champ = r.champion;
  const suites = [r.suite, r.val, r.holdout].filter(Boolean).join(" / ") || "—";
  const g = el("div", { class: "hm-graph" });
  drawers.push(() => drawRunGraph(g, rows));
  return el("div", { class: "hm-graph-card", title: "open in History", onclick: () => ctx.go("history", { run: r.id }) },
    el("div", { class: "hm-gc-label" },
      el("span", { class: `hm-run-status ${statusCls}` }, r.status || "—"),
      el("span", { class: "hm-run-when" }, fmtWhen(r.created_at)),
      runNameEditor(ctx, r),
      el("span", { class: "mono hm-run-id" }, r.id.slice(0, 10))),
    el("div", { class: "hm-gc-sub" },
      `${suites} · ${r.rounds_total ?? "—"} round${r.rounds_total === 1 ? "" : "s"}`,
      champ ? ` · ★ round ${dispRound(champ.round)} · comp ${f4(champ.composite)}` : " · no champion yet"),
    g);
}

function drawRunGraph(host, rows) {
  const scored = rows.filter((x) => x.total);
  if (!scored.length) { host.innerHTML = `<div class="hm-graph-empty">no completed evaluations yet</div>`; return; }
  const rounds = [...new Set(scored.map((x) => x.round))].sort((a, b) => a - b);
  const xi = new Map(rounds.map((rd, i) => [rd, i]));
  const series = [];
  for (const cond of COND_ORDER) {
    const pts = [];
    for (const rd of rounds) {
      const cells = scored.filter((x) => x.condition === cond && x.round === rd);
      if (!cells.length) continue; // test is sparse (on-demand) — only tested rounds get a point
      const mean = cells.reduce((a, c) => a + (c.score_sum / c.total) * 100, 0) / cells.length;
      pts.push({ i: xi.get(rd), v: mean });
    }
    if (pts.length) series.push({ cond, pts });
  }

  const rect = host.getBoundingClientRect();
  const W = rect.width > 50 ? Math.round(rect.width) : 420;
  const H = rect.height > 30 ? Math.round(rect.height) : 220;
  const padL = 44, padR = 12, padT = 8, padB = 20;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const n = rounds.length;
  const sx = (i) => padL + (n > 1 ? (i / (n - 1)) * plotW : plotW / 2);
  const sy = (v) => padT + plotH - (v / 100) * plotH;

  let a = "";
  for (const t of [0, 50, 100]) {
    const y = sy(t);
    a += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="grid"/><text x="${padL - 6}" y="${(y + 4).toFixed(1)}" class="ytick">${t}%</text>`;
  }
  const step = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 60))));
  for (let i = 0; i < n; i += step) {
    a += `<text x="${sx(i).toFixed(1)}" y="${(padT + plotH + 14).toFixed(1)}" class="xtick">r${dispRound(rounds[i])}</text>`;
  }

  let p = "";
  for (const s of series) {
    const c = COND_COLOR[s.cond];
    if (s.pts.length > 1) p += `<polyline points="${s.pts.map((q) => `${sx(q.i).toFixed(1)},${sy(q.v).toFixed(1)}`).join(" ")}" fill="none" stroke="${c}" stroke-width="2"/>`;
    for (const q of s.pts) p += `<circle cx="${sx(q.i).toFixed(1)}" cy="${sy(q.v).toFixed(1)}" r="2.6" fill="${c}"/>`;
  }
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="iter-chart hm-iter">${a}${p}</svg>`;
}

// Two-click inline delete (no native confirm dialog): first click arms ("Confirm?") for 3s, second click
// deletes. Running runs can't be deleted (the child is still writing) — the button is disabled with a hint.
function deleteButton(r, ctx) {
  const running = r.status === "running";
  const btn = el("button", { class: "btn-ghost sm hm-del", title: running ? "stop the run before deleting it" : "delete this run" }, "Delete");
  if (running) { btn.disabled = true; return btn; }
  let armed = false, timer = null;
  btn.onclick = async (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true; btn.textContent = "Confirm?"; btn.classList.add("danger");
      timer = setTimeout(() => { armed = false; btn.textContent = "Delete"; btn.classList.remove("danger"); }, 3000);
      return;
    }
    clearTimeout(timer);
    btn.textContent = "deleting…"; btn.disabled = true; btn.classList.remove("danger");
    const fail = (msg) => {
      console.error("run delete failed:", msg);
      btn.textContent = "✗ retry"; btn.title = String(msg); btn.classList.add("danger");
      btn.disabled = false; armed = false;
    };
    try {
      const res = await apiPost(`/api/run/${encodeURIComponent(r.id)}/delete`, {});
      if (!res.ok) return fail(res.error || "failed"); // e.g. "no such run" (stale server) / "stop the run first"
      await ctx.reload(); // re-renders the page without the deleted run (applySelection re-picks a run)
    } catch (err) {
      // apiPost throws on a non-2xx HTTP status — most often "HTTP 404 — no such run", which means the
      // running server predates the delete route (a stale, not-actually-restarted dashboard).
      fail(err?.message || "request error");
    }
  };
  return btn;
}
