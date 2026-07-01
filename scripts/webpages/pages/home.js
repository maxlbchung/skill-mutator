// Home — the landing / management page. Browse every skill and its runs, start a new mutation run, open
// a run on the Dashboard (the live timeline), or delete a finished run. The nav's skill/run pickers still
// work globally; this page is the fuller browse-and-manage surface. Static render + a signature-guarded
// live refresh so a run that finishes flips from "running" to "complete" without a manual reload.

import { $, el, apiPost, fmtWhen, shortModel, f4, dispRound } from "../lib/util.js";
import { openLaunchDrawer } from "../lib/launcher.js";

// Signature of everything the page renders (run set + statuses + rounds) — the live tick re-renders only
// when this changes, so an idle poll never rebuilds the list (and never resets an armed delete button).
function sigOf(ctx) {
  return (ctx.store.runs || []).map((r) => `${r.id}:${r.status}:${r.rounds_total}:${r.champion?.composite ?? ""}`).join("|");
}
let _sig = "";

export async function render(root, ctx) {
  _sig = sigOf(ctx);
  root.innerHTML = "";
  const skills = ctx.store.skills || [];
  const page = el("div", { class: "home-manage" });

  page.append(el("div", { class: "hm-head" },
    el("div", { class: "hm-head-text" },
      el("div", { class: "hm-brand" }, "skill‑mutator"),
      el("h2", { class: "hm-title" }, "Skills & runs"),
      el("div", { class: "sub" }, "Open a run on the Dashboard, start a new mutation, or delete a finished run.")),
    el("button", { class: "btn-primary", onclick: () => openLaunchDrawer(ctx) }, "▶ New run")));

  if (!skills.length) {
    page.append(el("div", { class: "empty" }, "No skills yet — start a mutation run with ▶ New run."));
    root.append(page);
    return;
  }
  for (const s of skills) page.append(skillCard(s, ctx));
  root.append(page);
}

// Live refresh: re-render only when the run set / statuses changed (a running run finishing, a new run
// appearing, a delete elsewhere) — keeps the management list current without yanking anything mid-interaction.
export function tick(ctx) {
  const root = $("#page-root");
  if (!root || !root.querySelector(".home-manage")) return;
  if (sigOf(ctx) === _sig) return;
  render(root, ctx);
}

function skillCard(s, ctx) {
  return el("div", { class: "hm-skill" },
    el("div", { class: "hm-skill-head" },
      el("div", { class: "hm-skill-id" },
        el("span", { class: "hm-skill-name" }, s.name),
        s.description ? el("span", { class: "hm-skill-desc" }, s.description) : null),
      el("span", { class: "hm-skill-count" }, `${s.runCount} run${s.runCount === 1 ? "" : "s"}`)),
    el("div", { class: "hm-runs" }, ...s.runs.map((r) => runRow(r, ctx))));
}

function runRow(r, ctx) {
  const ms = r.models ? r.models.split(",") : (r.model ? [r.model] : []);
  const champ = r.champion;
  const statusCls = r.status === "complete" ? "complete" : r.status === "running" ? "running" : "";
  const open = () => ctx.go("dashboard", { run: r.id });

  const info = el("div", { class: "hm-run-info", onclick: open, title: "open on the Dashboard" },
    el("span", { class: `hm-run-status ${statusCls}` }, r.status || "—"),
    el("span", { class: "hm-run-when" }, fmtWhen(r.created_at)),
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
