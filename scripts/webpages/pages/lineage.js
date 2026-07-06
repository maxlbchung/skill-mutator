// Lineage — the genome family tree of a run. Left: the champion→seed ASCII chain (click a hash to
// jump to its node). Right: an interactive SVG tree of every genome the run produced — kept genomes on
// the trunk, rejected/failed candidates as branches off the incumbent they mutated from. Drag to pan,
// wheel to zoom, click a node's ⊟/⊞ to collapse/expand its subtree, click a node to focus it (and
// open it in Round Analysis). Built entirely from the run's attempts (candidate_hash / parent_hash).

import { $, el, svg, dispRound } from "../lib/util.js";
import { verdict, openNodeDrawer, openBaselineDrawer } from "../lib/components.js";

export const live = false;

const DX = 230, DY = 64; // world spacing: depth → x, leaf-order → y
const collapsed = new Set();
let curRunId = null;
let viewT = { tx: 30, ty: 20, k: 1 };
let focusHash = null;
let nodesById = new Map();

export async function render(root, ctx) {
  const { store, params } = ctx;
  root.innerHTML = "";
  const detail = store.run;
  if (!detail || !detail.attempts?.length) { root.append(el("div", { class: "empty" }, "no run selected, or no rounds yet.")); return; }

  if (curRunId !== store.runId) { curRunId = store.runId; collapsed.clear(); viewT = { tx: 30, ty: 20, k: 1 }; focusHash = null; }
  if (params.focus) focusHash = params.focus;

  const model = buildModel(detail.attempts, detail.baseline);
  nodesById = model.byId;

  const layout = el("div", { class: "lin-layout" });
  const left = el("div", { class: "lin-ascii-col" },
    el("div", { class: "section-head", style: "margin-top:0;padding-top:0;border:none" }, "Lineage"),
    buildAscii(model, ctx));
  const right = el("div", { class: "lin-graph-col" },
    el("div", { class: "lin-graph-toolbar" },
      el("span", { class: "dim" }, "drag to pan · wheel to zoom · click ⊟ to collapse"),
      el("button", { class: "btn-ghost sm", onclick: () => { viewT = { tx: 30, ty: 20, k: 1 }; applyTransform(); } }, "⤢ reset view")),
    el("div", { class: "lin-graph", id: "lin-graph" }));
  layout.append(left, right);
  root.append(layout);

  drawGraph(model, ctx);
  if (focusHash && model.byId.has(focusHash)) centerOn(focusHash);
}

// ── model: genomes + failed candidates as a parent/child tree ─────────────────
function buildModel(attempts, baseline = null) {
  const byHash = new Map();   // hash -> node
  const failNodes = [];
  const attemptByHash = new Map();
  for (const a of attempts) if (a.candidate_hash && !attemptByHash.has(a.candidate_hash)) attemptByHash.set(a.candidate_hash, a);

  for (const a of attempts) {
    if (a.candidate_hash) {
      if (!byHash.has(a.candidate_hash)) {
        byHash.set(a.candidate_hash, {
          id: a.candidate_hash, hash: a.candidate_hash, parent: a.parent_hash || null,
          round: a.round, rounds: [a.round], attempt: a, fail: false,
        });
      } else byHash.get(a.candidate_hash).rounds.push(a.round);
    } else {
      // mutate/critic failure → a dead leaf hanging off the incumbent it tried to mutate
      failNodes.push({ id: `fail-${a.round}`, hash: null, parent: a.parent_hash || null, round: a.round, attempt: a, fail: true });
    }
  }

  const byId = new Map();
  for (const n of byHash.values()) byId.set(n.id, n);
  for (const n of failNodes) byId.set(n.id, n);

  // The no-skill baseline is a standalone block, NOT an ancestor of the seed: a synthetic root node
  // with no genome, no parent and no children, drawn above the tree. Only when the run measured it (--floor).
  if (baseline) {
    byId.set("__baseline__", { id: "__baseline__", hash: null, parent: null, round: -1, attempt: null, fail: false, baseline: true });
  }

  // children
  const children = new Map();
  const add = (pid, cid) => { if (!children.has(pid)) children.set(pid, []); children.get(pid).push(cid); };
  const roots = [];
  for (const n of byId.values()) {
    if (n.parent && byId.has(n.parent)) add(n.parent, n.id);
    else roots.push(n.id);
  }
  // baseline block first, so it lays out above the seed's tree
  const bi = roots.indexOf("__baseline__");
  if (bi > 0) roots.unshift(...roots.splice(bi, 1));
  // sort children by round for stable layout
  for (const arr of children.values()) arr.sort((a, b) => (byId.get(a).round - byId.get(b).round));
  // champion = last accepted hash-bearing attempt
  let champion = null;
  for (let i = attempts.length - 1; i >= 0; i--) { const a = attempts[i]; if (a.accepted && a.candidate_hash) { champion = a.candidate_hash; break; } }

  return { byId, children, roots, champion, attemptByHash };
}

// ── layout (left→right tidy tree) ─────────────────────────────────────────────
function layoutTree(model) {
  const { byId, children, roots } = model;
  const pos = new Map();
  let leaf = 0;
  const depthOf = new Map();
  const visit = (id, depth) => {
    depthOf.set(id, depth);
    const kids = (collapsed.has(id) ? [] : (children.get(id) || []));
    if (!kids.length) {
      pos.set(id, { x: depth * DX, y: leaf * DY });
      leaf += 1;
      return pos.get(id).y;
    }
    const ys = kids.map((c) => visit(c, depth + 1));
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    pos.set(id, { x: depth * DX, y });
    return y;
  };
  for (const r of roots) visit(r, 0);
  let maxX = 0, maxY = 0;
  for (const p of pos.values()) { maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  return { pos, depthOf, width: maxX + DX, height: maxY + DY };
}

// ── ASCII lineage — every round in order, one compact line each (incl. failed rounds). When the run
// measured the no-skill baseline it sits ABOVE the chain as its own separated block (it is not the
// seed's parent), clicking through to the baseline drawer (and the baseline node in the graph). ─────────
function buildAscii(model, ctx) {
  const box = el("div", { class: "lineage" });
  const attempts = ctx.store.run?.attempts || [];
  if (!attempts.length) { box.append(el("div", { class: "dim" }, "no rounds yet")); return box; }
  if (model.byId.has("__baseline__")) {
    box.append(el("div", {
      class: "lin-row lin-baseline",
      onclick: () => { focusHash = null; centerOn("__baseline__"); openBaselineDrawer(ctx); },
    },
      el("span", { class: "lin-conn" }, "●"),
      el("span", { class: "lin-rd" }, "baseline"),
      el("span", { class: "lin-x", title: "bare agent — no skill" }, "∅")));
  }
  attempts.forEach((a, i) => {
    const hash = a.candidate_hash;
    const isChamp = hash && hash === model.champion;
    const isFail = !hash;
    const last = i === attempts.length - 1;
    const connector = i === 0 ? "●" : last ? "└─" : "├─";
    box.append(el("div", {
      class: `lin-row${focusHash === hash ? " focus" : ""}${isFail ? " fail" : ""}`,
      onclick: hash ? () => { focusHash = hash; centerOn(hash); ctx.go("lineage", { run: ctx.store.runId, focus: hash }); } : null,
    },
      el("span", { class: "lin-conn" }, connector),
      el("span", { class: "lin-rd" }, `round ${dispRound(a.round)}`),
      isChamp ? el("span", { class: "lin-star", title: "champion" }, "★") : null,
      isFail ? el("span", { class: "lin-x", title: "no genome (mutate/critic failed)" }, "✗") : null));
  });
  return box;
}

// ── interactive graph ─────────────────────────────────────────────────────────
let gEl = null, svgEl = null;

function drawGraph(model, ctx) {
  const host = $("#lin-graph");
  if (!host) return;
  host.innerHTML = "";
  const lt = layoutTree(model);
  const { pos } = lt;

  svgEl = svg("svg", { class: "lin-svg" });
  const edges = svg("g", { class: "lin-edges" });
  gEl = svg("g", { class: "lin-zoom" });
  gEl.append(edges);

  // edges parent → child (elbow)
  for (const [pid, kids] of model.children) {
    if (collapsed.has(pid)) continue;
    const pp = pos.get(pid); if (!pp) continue;
    for (const cid of kids) {
      const cp = pos.get(cid); if (!cp) continue;
      const x1 = pp.x + 150, y1 = pp.y + 18, x2 = cp.x, y2 = cp.y + 18;
      const mx = (x1 + x2) / 2;
      edges.append(svg("path", { d: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`, class: "lin-edge", fill: "none" }));
    }
  }

  // nodes
  for (const [id, p] of pos) {
    const n = model.byId.get(id);
    const a = n.attempt;
    const v = n.baseline ? { vcls: "v-baseline", label: "bare agent — no skill", cls: "baseline" }
      : n.fail ? { vcls: "v-fail", label: "fail", cls: "reject" } : verdict(a);
    const isChamp = n.hash && n.hash === model.champion;
    const g = svg("g", { class: `lin-node ${v.cls}${focusHash === n.hash ? " focus" : ""}${isChamp ? " champ" : ""}`, transform: `translate(${p.x},${p.y})` });
    g.append(svg("rect", { class: "lin-box", x: 0, y: 0, rx: 7, width: 150, height: 36 }));
    const title = svg("text", { class: "lin-t1", x: 9, y: 15 }); title.textContent = n.baseline ? "baseline" : `round ${dispRound(n.round)}${isChamp ? "  ★" : ""}`;
    const sub = svg("text", { class: "lin-t2", x: 9, y: 28 }); sub.textContent = n.fail ? "✗ " + (a.note || "failed").slice(0, 16) : v.label;
    g.append(title, sub);
    g.append(svg("circle", { class: `lin-dot ${v.vcls}`, cx: 140, cy: 10, r: 4 }));
    // collapse toggle when there are children
    const kids = model.children.get(id) || [];
    if (kids.length) {
      const tg = svg("g", { class: "lin-toggle" });
      tg.append(svg("circle", { cx: 150, cy: 18, r: 8 }));
      const tt = svg("text", { class: "lin-tg-t", x: 150, y: 21.5, "text-anchor": "middle" }); tt.textContent = collapsed.has(id) ? "+" : "–";
      tg.append(tt);
      tg.addEventListener("click", (e) => { e.stopPropagation(); collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id); drawGraph(model, ctx); });
      g.append(tg);
    }
    g.addEventListener("click", (e) => { e.stopPropagation(); openNodePopup(n, ctx, e); });
    gEl.append(g);
  }

  svgEl.append(gEl);
  host.append(svgEl);
  applyTransform();
  wirePanZoom(host);
}

function applyTransform() {
  if (gEl) gEl.setAttribute("transform", `translate(${viewT.tx},${viewT.ty}) scale(${viewT.k})`);
}

function centerOn(hash) {
  const host = $("#lin-graph");
  if (!host || !gEl) return;
  // recompute position from current layout state
  const model = { byId: nodesById, children: childrenFromNodes(), roots: rootsFromNodes() };
  const { pos } = layoutTree(model);
  const p = pos.get(hash);
  if (!p) return;
  const r = host.getBoundingClientRect();
  viewT.tx = r.width / 2 - (p.x + 75) * viewT.k;
  viewT.ty = r.height / 2 - (p.y + 18) * viewT.k;
  applyTransform();
}
// rebuild children/roots from nodesById (used by centerOn, which only has the node map)
function childrenFromNodes() {
  const children = new Map();
  for (const n of nodesById.values()) if (n.parent && nodesById.has(n.parent)) { if (!children.has(n.parent)) children.set(n.parent, []); children.get(n.parent).push(n.id); }
  for (const arr of children.values()) arr.sort((a, b) => nodesById.get(a).round - nodesById.get(b).round);
  return children;
}
function rootsFromNodes() {
  const roots = [];
  for (const n of nodesById.values()) if (!n.parent || !nodesById.has(n.parent)) roots.push(n.id);
  // same baseline-first ordering as buildModel, so centerOn matches the drawn layout
  const bi = roots.indexOf("__baseline__");
  if (bi > 0) roots.unshift(...roots.splice(bi, 1));
  return roots;
}

function wirePanZoom(host) {
  svgEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = host.getBoundingClientRect();
    const cx = e.clientX - r.left, cy = e.clientY - r.top;
    const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const k2 = Math.max(0.25, Math.min(2.5, viewT.k * f));
    // zoom around cursor
    viewT.tx = cx - (cx - viewT.tx) * (k2 / viewT.k);
    viewT.ty = cy - (cy - viewT.ty) * (k2 / viewT.k);
    viewT.k = k2;
    applyTransform();
  }, { passive: false });
  svgEl.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    const sx = e.clientX, sy = e.clientY, t0 = { ...viewT };
    svgEl.classList.add("panning");
    const mv = (ev) => { viewT.tx = t0.tx + (ev.clientX - sx); viewT.ty = t0.ty + (ev.clientY - sy); applyTransform(); };
    const up = () => { svgEl.classList.remove("panning"); window.removeEventListener("mousemove", mv); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", mv);
    window.addEventListener("mouseup", up);
  });
}

// The lineage node popup is the SAME content as the Home popup (components.openNodeDrawer — or the
// baseline drawer for the synthetic baseline node); we just add the graph focus highlight first.
function openNodePopup(n, ctx, e) {
  focusHash = n.hash;
  for (const g of document.querySelectorAll(".lin-node")) g.classList.remove("focus");
  e.currentTarget.classList.add("focus");
  if (n.baseline) openBaselineDrawer(ctx);
  else openNodeDrawer(ctx, n.round);
}
