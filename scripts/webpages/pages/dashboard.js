// Dashboard — watch ONE run live: the title/round-controller card, the optimization curve, and the
// per-round timeline (with the standalone baseline card before round 1). Only the banner / launches /
// timeline / curve regions repaint on the 1.5s poll. The "New run" launcher lives in lib/launcher.js.

import { $, el, api, f4, apiPost, fmtWhen, shortModel, dispRound, switchToggle } from "../lib/util.js";
import { nodeCard, baselineCard, curve, openNodeDrawer } from "../lib/components.js";
import { openLaunchDrawer } from "../lib/launcher.js";

let selectedRound = null;
let dragging = false, justDragged = false; // drag-to-scroll state for the timeline strip

export async function render(root, ctx) {
  if (!root.querySelector(".home-page")) buildSkeleton(root, ctx);
  updateBanner(ctx);
  updateRoundBar(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
}

// Live tick (poll): refresh the dynamic regions IN PLACE without a full re-render, preserving the page
// scroll and the timeline's horizontal scroll so a live run doesn't yank the view every 1.5s.
export function tick(ctx) {
  if (!document.querySelector(".home-page")) return; // not built yet (route hasn't rendered)
  const y = window.scrollY, x = window.scrollX;
  updateBanner(ctx);
  updateRoundBar(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
  window.scrollTo(x, y);
}

function buildSkeleton(root, ctx) {
  root.innerHTML = "";
  root.append(el("div", { class: "home-page" },
    // Top row, two columns: the run/title card (left) and the optimization curve (right).
    el("div", { class: "home-top" },
      titleCard(ctx),
      el("div", { class: "curve-col" },
        el("div", { id: "home-curve", class: "curve-host" }))),
    el("div", { id: "home-launches" }),
    el("div", { class: "section-head" }, "Run timeline"),
    el("div", { id: "home-timeline" })));
}

// The run/title card (left of the top row): a header with the skill name, a status pill and the two launch
// actions, then a tidy two-column meta grid. Built ONCE; the launch buttons read ctx at click time, so the
// live poll only repaints the dynamic parts (#tc-title / #tc-status / #tc-meta) via updateBanner.
function titleCard(ctx) {
  return el("div", { class: "title-card" },
    el("div", { class: "tc-head" },
      el("div", { class: "tc-id" },
        el("h2", { id: "tc-title", class: "tc-title" }, "—"),
        el("span", { id: "tc-status", class: "tc-status" })),
      el("div", { class: "tc-actions" },
        el("button", { class: "btn-primary", onclick: () => openLaunchDrawer(ctx) }, "▶ New run"))),
    el("div", { id: "tc-meta", class: "tc-meta" }),
    // The round controller (live bar + ± / stop·resume) — repainted in place by updateRoundBar.
    el("div", { id: "tc-rounds" }));
}

// ── round controller (live bar + inline ± / stop·resume on the OPEN run) ──────────
// The mutator's round CAP (runs.rounds_target) is re-read by the loop every iteration, so every move lands
// at a clean round boundary — never mid-build. The bar is 1-indexed (round 0 is the first round, so it
// fills one unit; round `cap` fills it completely); its leading edge is the current round, its right end
// the desired round count (cap + 1, since rounds run 0..cap inclusive). Three buttons control it:
//   • –  (remove) — lower the cap by one (floored at the current round); only meaningful while running.
//   • ■/▶ (stop·resume) — while running, set the cap to the current round so the loop halts after it;
//                          while stopped/finished, ▶ resumes by adding one round (spends tokens).
//   • +  (add)    — raise the cap by one: a running loop continues, a finished one is RESUMED.
// Add/resume need a replayable run (launch_json); legacy runs must be re-started with "New run" first.
//
// Repainted in place each poll, but only when its signature (run · round · cap · status · replayable)
// changes — so an idle tick never touches the DOM and the running fill's stripe animation runs uninterrupted.
function updateRoundBar(ctx) {
  const host = $("#tc-rounds");
  if (!host) return;
  const run = ctx.store.run?.run;
  if (!run) { host.innerHTML = ""; host.dataset.sig = ""; return; }
  const attempts = ctx.store.run?.attempts || [];
  const maxRound = attempts.reduce((mx, a) => Math.max(mx, a.round || 0), 0);
  const cap = run.rounds_target != null ? run.rounds_target : maxRound;
  const running = run.status === "running";
  // runDetail doesn't compute `replayable`; the enriched runs list does — fall back to the run's own spec.
  const listed = (ctx.store.runs || []).find((r) => r.id === run.id);
  const replayable = listed ? !!listed.replayable : !!run.launch_json;

  const sig = `${run.id}|${maxRound}|${cap}|${running}|${replayable}`;
  if (host.dataset.sig === sig) return; // unchanged — leave the DOM (and the live animation) alone
  host.dataset.sig = sig;
  host.innerHTML = "";
  host.append(roundBar(ctx, { runId: run.id, maxRound, cap, running, replayable }));
}

function roundBar(ctx, { runId, maxRound, cap, running, replayable }) {
  // Rounds display 1-based (seed = round 1): internal r = 0..cap inclusive ⇒ cap + 1 rounds, shown as
  // rounds 1..cap+1. The bar fills one unit per completed round; the fill fraction is unchanged by the
  // display shift — only the labels are +1 (dispRound).
  const total = Math.max(cap + 1, 1);
  const doneUnits = Math.min(Math.max(maxRound + 1, 0), total);
  const pct = Math.max(0, Math.min(100, (doneUnits / total) * 100));
  const done = !running && maxRound >= cap;

  const fill = el("div", { class: `rc-fill${running ? " running" : done ? " done" : ""}`, style: `width:${pct.toFixed(1)}%` });
  const line = el("div", { class: "rc-line", style: `left:${pct.toFixed(1)}%` });
  // Current-round label rides the leading edge: tucked INSIDE the fill once there's room, otherwise sitting
  // just to its right on the track. Hidden once the bar is full (it would collide with the cap label).
  const cur = maxRound >= cap ? null
    : el("div", { class: `rc-cur ${pct >= 18 ? "inside" : "outside"}`, style: `left:${pct.toFixed(1)}%` }, `round ${dispRound(maxRound)}`);
  const end = el("div", { class: "rc-end" }, `${total} round${total === 1 ? "" : "s"}`);
  const bar = el("div", { class: "rc-bar", title: `round ${dispRound(maxRound)} — ${doneUnits} of ${total} rounds${running ? " · running" : ""}` }, fill, line, cur, end);

  const status = el("div", { class: "rc-status" });
  async function act(action) {
    status.textContent = "working…"; status.className = "rc-status";
    try {
      const res = await apiPost("/api/control", { runId, action, rounds: 1 });
      if (!res.ok) { status.textContent = "✗ " + res.error; status.className = "rc-status err"; return; }
      ctx.setRun(runId);     // follow the run we just acted on
      await ctx.reload();    // repaints the bar from fresh state (drops this status line)
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "rc-status err"; }
  }

  const minus = el("button", {
    class: "rc-btn", disabled: running ? null : "",
    title: running ? "remove a round — lower the cap" : "lower the cap (only while the run is live)",
    onclick: () => act("remove"),
  }, "–");
  const plus = el("button", {
    class: "rc-btn", disabled: replayable ? null : "",
    title: replayable ? "add a round — raise the cap" : "legacy run — restart with “New run” to add rounds",
    onclick: () => act("add"),
  }, "+");
  const toggle = running
    ? el("button", { class: "rc-btn stop", title: "stop after this round", onclick: () => act("stop") }, "■")
    : el("button", {
        class: "rc-btn resume", disabled: replayable ? null : "",
        title: replayable ? "resume — add a round and continue (spends tokens)" : "legacy run — restart with “New run” to resume",
        onclick: () => act("add"),
      }, "▶");

  return el("div", { class: "rc" },
    el("div", { class: "rc-row" },
      el("div", { class: "rc-barwrap" }, bar),
      el("div", { class: "rc-btns" }, minus, toggle, plus)),
    status);
}

// ── dynamic regions ───────────────────────────────────────────────────────────
// Repaint only the title card's dynamic parts (the skeleton + launch buttons are built once). The launch
// actions live in the static header, so they never flicker on the live poll.
function updateBanner(ctx) {
  const titleEl = $("#tc-title"), statusEl = $("#tc-status"), metaEl = $("#tc-meta");
  if (!titleEl || !metaEl) return;
  const run = ctx.store.run?.run;
  if (!run) {
    titleEl.textContent = ctx.store.skills.length ? "No run selected" : "No runs yet";
    statusEl.textContent = ""; statusEl.className = "tc-status";
    metaEl.innerHTML = "";
    metaEl.append(el("div", { class: "tc-empty" }, ctx.store.skills.length ? "Pick a run from the top-right, or start a fresh one with ▶ New run." : "Start one with ▶ New run."));
    return;
  }
  titleEl.textContent = run.skill_name || "—";
  statusEl.textContent = run.status || "?";
  statusEl.className = `tc-status ${run.status === "complete" ? "complete" : run.status === "running" ? "running" : ""}`;

  // Round progress now lives in the round-controller bar (updateRoundBar), so it's dropped from this grid.
  const ms = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  const champ = run.champion;

  const pair = (k, ...v) => el("div", { class: "tc-pair" }, el("span", { class: "tc-k" }, k), el("span", { class: "tc-v" }, ...v));
  const pairs = [
    pair("run", el("span", { class: "mono" }, run.id.slice(0, 12))),
    pair("suite", run.suite || "—"),
    run.holdout ? pair("holdout", run.holdout) : null,
    pair(ms.length > 1 ? "models" : "model", ms.map(shortModel).join(", ") || "—"),
    pair("replicates", String(run.replicates ?? "—")),
    champ ? pair("champion", el("b", {}, `round ${dispRound(champ.round)}`), `  ·  comp ${f4(champ.composite)}`) : null,
  ].filter(Boolean);
  metaEl.innerHTML = "";
  for (const p of pairs) metaEl.append(p);
}

function updateLaunches(ctx) {
  const host = $("#home-launches");
  if (!host) return;
  host.innerHTML = "";
  const all = ctx.store.launches || [];
  // Live progress belongs to the OPEN run only: surface the running stream just while the run you're
  // viewing is actually running. Single writer → at most one run runs at a time, so the live launch IS
  // this run; switch to a finished run and a background run's stream no longer follows you.
  const running = ctx.store.run?.run?.status === "running"
    ? all.filter((l) => l.real && l.status === "running")
    : [];
  // ALWAYS surface the most recent FAILED launch (bad sandbox, broken seed, a child that died on startup),
  // so a run that did nothing is never silent — the exact reason rides along in its tail.
  const failed = all.filter((l) => l.real && l.status === "failed").slice(0, 1);
  const ls = [...running, ...failed];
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
  if (!detail || !detail.attempts?.length) { tl.innerHTML = ""; cv.innerHTML = ""; tl.append(el("div", { class: "empty" }, "no rounds yet")); return; }

  // Persistent scroll container: build the .tree ONCE and reuse it across live polls so its scrollLeft
  // (and any in-flight drag) survives. We reconcile cards by round rather than rebuilding the strip: an
  // idle poll touches the DOM zero times — so native/trackpad scrolling is never interrupted (the bug
  // behind "live update screws with scrolling") — and a live poll rebuilds only the card that changed.
  let tree = tl.querySelector(".tree");
  if (!tree) { tl.innerHTML = ""; tree = el("div", { class: "tree" }); wireDragScroll(tree); tl.append(tree); }
  if (!dragging) reconcileCards(tree, detail.attempts, ctx, detail.baseline); // mid-drag: leave cards as-is
  cv.innerHTML = "";
  cv.append(curve(detail.attempts, (round) => openNode(ctx, round), { suite: detail.run?.suite, holdout: detail.run?.holdout }));
}

// Diff the existing cards against the attempts by round: keep unchanged cards in place (so scrolling is
// never interrupted), rebuild only those whose data changed, append new rounds, drop vanished ones. The
// signature is the full attempt JSON plus the selected flag, so anything a card renders forces a rebuild.
// The no-skill baseline (when present) is a fixed leading card BEFORE round 1, keyed "__baseline__".
function reconcileCards(tree, attempts, ctx, baseline) {
  // Leading baseline card (standalone — not a round). Reconciled by its own signature so the live poll
  // leaves it untouched when unchanged; offsets the round cards by one slot when present.
  let offset = 0;
  const existingBase = tree.querySelector('[data-round="__baseline__"]');
  if (baseline) {
    const sig = "base|" + JSON.stringify(baseline);
    let card = existingBase;
    if (!card || card.dataset.sig !== sig) {
      const fresh = baselineCard(baseline);
      fresh.dataset.round = "__baseline__"; fresh.dataset.sig = sig;
      if (card) tree.replaceChild(fresh, card); else tree.insertBefore(fresh, tree.firstChild);
      card = fresh;
    }
    if (tree.firstChild !== card) tree.insertBefore(card, tree.firstChild);
    offset = 1;
  } else if (existingBase) existingBase.remove();

  const existing = new Map();
  for (const child of Array.from(tree.children)) if (child.dataset.round !== "__baseline__") existing.set(child.dataset.round, child);
  attempts.forEach((a, i) => {
    const key = String(a.round);
    const sig = JSON.stringify(a) + "|" + (selectedRound === a.round);
    let card = existing.get(key);
    if (!card || card.dataset.sig !== sig) {
      const fresh = nodeCard(a, { selected: selectedRound === a.round, onClick: () => openNode(ctx, a.round) });
      fresh.dataset.round = key; fresh.dataset.sig = sig;
      if (card) tree.replaceChild(fresh, card); // swap in place
      card = fresh; existing.set(key, fresh);
    }
    const at = tree.children[i + offset];
    if (at !== card) tree.insertBefore(card, at || null); // place/move into round order (after the baseline)
  });
  const wanted = new Set(attempts.map((a) => String(a.round)));
  for (const child of Array.from(tree.children)) if (child.dataset.round !== "__baseline__" && !wanted.has(child.dataset.round)) child.remove();
}

// Click-and-drag horizontal panning for the timeline strip — a friendlier alternative to the thin
// native scrollbar. Wired once to the persistent .tree; window listeners are added only for the
// duration of a drag (no leaks). A small movement threshold distinguishes a pan from a card click:
// after a real drag we swallow the trailing click so it doesn't open a card popup.
function wireDragScroll(tree) {
  tree.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.pointerType === "touch") return; // leave touchscreen native scroll alone
    const startX = e.clientX, startScroll = tree.scrollLeft;
    let moved = false;
    dragging = true;
    tree.classList.add("grabbing");
    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      if (Math.abs(dx) > 4) moved = true;
      tree.scrollLeft = startScroll - dx;
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      tree.classList.remove("grabbing");
      dragging = false;
      justDragged = moved;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
  // capture phase: intercept the post-drag click before it reaches a card's onclick
  tree.addEventListener("click", (e) => {
    if (justDragged) { e.preventDefault(); e.stopPropagation(); justDragged = false; }
  }, true);
}

// ── node popup (shared with Lineage via components.openNodeDrawer) ──────────────
function openNode(ctx, round) {
  selectedRound = round;
  openNodeDrawer(ctx, round);
}
