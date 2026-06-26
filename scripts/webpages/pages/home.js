// Home — pick the skill (nav), launch a mutation run by hand (a right-sidebar drawer popup), and watch
// the current run's cycle timeline live. Only the banner / launches / timeline / curve regions repaint
// on the 1.5s poll; the timeline is the live surface (the launch form lives in the drawer, on demand).

import { $, el, f4, apiPost, fmtWhen } from "../lib/util.js";
import { nodeCard, curve, openNodeDrawer } from "../lib/components.js";

let selectedRound = null;

export async function render(root, ctx) {
  if (!root.querySelector(".home-page")) buildSkeleton(root, ctx);
  updateBanner(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
}

// Live tick (poll): refresh the dynamic regions IN PLACE without a full re-render, preserving the page
// scroll and the timeline's horizontal scroll so a live run doesn't yank the view every 1.5s.
export function tick(ctx) {
  if (!document.querySelector(".home-page")) return; // not built yet (route hasn't rendered)
  const y = window.scrollY, x = window.scrollX;
  updateBanner(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
  window.scrollTo(x, y);
}

function buildSkeleton(root, ctx) {
  root.innerHTML = "";
  root.append(el("div", { class: "home-page" },
    el("div", { id: "home-banner" }),
    el("div", { class: "home-toolbar" },
      el("button", { class: "btn-primary", onclick: () => openLaunchDrawer(ctx) }, "▶ Run a mutation")),
    el("div", { id: "home-launches" }),
    el("div", { class: "section-head" }, "Run timeline"),
    el("div", { id: "home-timeline" }),
    el("div", { class: "section-head" }, "Optimization curve"),
    el("div", { id: "home-curve" })));
}

// ── launch form (right-sidebar drawer popup) ──────────────────────────────────
function openLaunchDrawer(ctx) {
  const cfg = ctx.store.cfg || {};
  const suites = Object.keys(cfg.suites || {});
  const models = cfg.models || [];
  const seeds = cfg.seeds || [];
  const opt = (v, label, sel) => el("option", { value: v, ...(sel ? { selected: "" } : {}) }, label ?? v);

  const seedSel = el("select", {}, ...seeds.map((s, i) => opt(s.dir, `${s.name} — ${s.description || s.dir}`, i === 0)));
  const suiteSel = el("select", {}, ...suites.map((s, i) => opt(s, s, i === 0)));
  const holdoutSel = el("select", {}, opt("", "(none)", true), ...suites.map((s) => opt(s, s)));
  const modelSel = el("select", {}, ...models.map((m) => opt(m, m, m === cfg.model)));
  const mutSel = el("select", {}, ...models.map((m) => opt(m, m, m === cfg.mutatorModel)));
  const reps = el("input", { type: "number", min: "1", max: "20", value: String(cfg.replicates ?? 5) });
  const rounds = el("input", { type: "number", min: "1", max: "50", value: String(cfg.rounds ?? 8) });
  const keepChk = el("input", { type: "checkbox" });
  const status = el("div", { class: "lf-status" });

  const field = (label, control) => el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, label), control);

  const start = el("button", { class: "btn-primary", onclick: async () => {
    const body = {
      real: true, skillDir: seedSel.value || null, suite: suiteSel.value, holdout: holdoutSel.value || null,
      model: modelSel.value, mutatorModel: mutSel.value, replicates: Number(reps.value) || undefined,
      rounds: Number(rounds.value) || undefined, keep: keepChk.checked,
    };
    status.textContent = "starting…"; status.className = "lf-status";
    try {
      const res = await apiPost("/api/launch", body);
      if (!res.ok) { status.textContent = "✗ " + res.error; status.className = "lf-status err"; return; }
      status.textContent = `✓ started — ${res.launch.cmd}`; status.className = "lf-status ok";
      setTimeout(() => { ctx.closeDrawer(); ctx.reload(); }, 700);
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "lf-status err"; }
  } }, "▶ Start run");

  const nodes = [
    el("h3", {}, "Run a mutation"),
    el("div", { class: "sub" }, "Configure and start a mutation run (run.mjs). This spends tokens."),
    el("div", { class: "lf-drawer" },
      field("seed skill", seedSel),
      field("suite (train)", suiteSel),
      field("holdout (report-only)", holdoutSel),
      field("eval model", modelSel),
      field("mutator model", mutSel),
      el("div", { class: "lf-row2" }, field("replicates", reps), field("rounds", rounds)),
      el("label", { class: "lf-check" }, keepChk, el("span", {}, "keep cell artifacts")),
      start, status),
  ];
  ctx.openDrawer(nodes, null);
}

// ── dynamic regions ───────────────────────────────────────────────────────────
function updateBanner(ctx) {
  const host = $("#home-banner");
  if (!host) return;
  host.innerHTML = "";
  const run = ctx.store.run?.run;
  if (!run) {
    host.append(el("div", { class: "empty" }, ctx.store.skills.length ? "no run selected" : "no runs yet — start one with “Run a mutation”."));
    return;
  }
  const champ = run.champion;
  host.append(el("div", { class: `banner ${run.status === "complete" ? "complete" : ""}` },
    el("span", { class: "kv" }, "skill ", el("b", {}, run.skill_name || "—")),
    el("span", { class: "kv" }, "run ", el("b", {}, run.id.slice(0, 12))),
    el("span", { class: "kv" }, "suite ", el("b", {}, run.suite || "—"), run.holdout ? ` · holdout ${run.holdout}` : ""),
    el("span", { class: "kv" }, `model ${run.model}`),
    el("span", { class: "kv" }, `replicates ${run.replicates}`),
    el("span", { class: "kv" }, "status ", el("b", {}, run.status || "?")),
    champ ? el("span", { class: "kv" }, "champion ", el("b", {}, `round ${champ.round}`), ` comp ${f4(champ.composite)}`) : null));
}

function updateLaunches(ctx) {
  const host = $("#home-launches");
  if (!host) return;
  // dry runs are noise — only surface real (token-spending) launches.
  const ls = (ctx.store.launches || []).filter((l) => l.real);
  host.innerHTML = "";
  if (!ls.length) return;
  for (const l of ls) {
    host.append(el("div", { class: `launch-card ${l.status}` },
      el("div", { class: "launch-head" },
        el("span", { class: `launch-dot ${l.status}` }),
        el("b", {}, l.real ? "REAL" : "dry"),
        el("span", { class: "mono" }, l.cmd),
        el("span", { class: "launch-meta" }, `${l.status}${l.code != null ? ` (exit ${l.code})` : ""} · ${fmtWhen(l.startedAt)}`),
        l.status === "running" ? el("button", { class: "btn-ghost sm", onclick: async () => { await apiPost(`/api/launch/${l.id}/stop`, {}); ctx.reload(); } }, "stop") : null),
      l.tail?.length ? el("pre", { class: "launch-tail" }, l.tail.slice(-12).join("\n")) : null));
  }
}

function updateTimeline(ctx) {
  const tl = $("#home-timeline"), cv = $("#home-curve");
  if (!tl || !cv) return;
  const detail = ctx.store.run;
  const prevTree = tl.querySelector(".tree");
  const scrollLeft = prevTree ? prevTree.scrollLeft : 0; // preserve horizontal scroll across the rebuild
  tl.innerHTML = ""; cv.innerHTML = "";
  if (!detail || !detail.attempts?.length) { tl.append(el("div", { class: "empty" }, "no rounds yet")); return; }
  const tree = el("div", { class: "tree" });
  for (const a of detail.attempts) tree.append(nodeCard(a, { selected: selectedRound === a.round, onClick: () => openNode(ctx, a.round) }));
  tl.append(tree);
  tree.scrollLeft = scrollLeft;
  cv.append(curve(detail.attempts, (round) => openNode(ctx, round)));
}

// ── node popup (shared with Lineage via components.openNodeDrawer) ──────────────
function openNode(ctx, round) {
  selectedRound = round;
  openNodeDrawer(ctx, round);
}
