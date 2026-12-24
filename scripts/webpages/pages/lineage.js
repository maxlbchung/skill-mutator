// Lineage — the run's genome graph, drawn in the shape that matches HOW the strategy searches.
//
// Greedy/branching (no pool): a parent→child TREE of every attempt the run produced — the seed card at
// the root, kept genomes, rejected candidates and mutate failures all hanging off the incumbent they
// mutated from (plus the standalone baseline card when the run measured the no-skill floor). Edges on
// the champion's ancestor chain are VIOLET (the path to the winner); every other edge is grey (a path
// to a non-winner).
//
// Population: one column per generation (round); each column is the POOL of genomes alive at that
// generation (the GA's pool_snapshot). A genome that survives keeps a stable horizontal lane, so its
// life reads as a straight "survival line" across columns; when it's evicted the line stops. A genome
// ENTERING the pool is linked back to the pool member(s) it came from: a SOLID edge to its parent, a
// DASHED edge to each crossover/merge parent. Rejected candidates and mutate failures are NOT pool
// members, so they don't clutter the population view (they live on the Round Analysis page).

import { $, el, svg, dispRound } from "../lib/util.js";
import { verdict, openNodeDrawer, openBaselineDrawer } from "../lib/components.js";

export const live = false;

const COL_W = 200, ROW_H = 60, BOX_W = 158, BOX_H = 40;  // population columns
const DX = 230, DY = 64, TBOX_W = 150, TBOX_H = 36;      // greedy/branching tree
let curRunId = null;
let viewT = { tx: 40, ty: 40, k: 1 };
let focusHash = null;
let lastModel = null;
let lastMode = "pop";
let treePos = new Map(); // tree mode: node id -> {x,y} of the last drawn layout

export async function render(root, ctx) {
  const { store, params } = ctx;
  root.innerHTML = "";
  const detail = store.run;
  if (!detail || !detail.attempts?.length) { root.append(el("div", { class: "empty" }, "no run selected, or no rounds yet.")); return; }

  if (curRunId !== store.runId) { curRunId = store.runId; viewT = { tx: 40, ty: 40, k: 1 }; focusHash = null; }
  if (params.focus) focusHash = params.focus;

  // Only the population strategy stores pool snapshots; greedy/branching (and legacy val-less runs)
  // search a tree, so they get the tree view. Snapshot presence backstops a missing strategy field.
  const isPop = detail.run?.strategy === "population" || detail.attempts.some((a) => a.pool_snapshot);
  const model = isPop ? buildPopulationModel(detail.attempts, detail.baseline) : buildTreeModel(detail.attempts, detail.baseline);
  lastModel = model;
  lastMode = isPop ? "pop" : "tree";

  const layout = el("div", { class: "lin-layout" });
  const left = el("div", { class: "lin-ascii-col" },
    el("div", { class: "section-head", style: "margin-top:0;padding-top:0;border:none" }, "Lineage"),
    buildAscii(model, ctx));
  const right = el("div", { class: "lin-graph-col" },
    el("div", { class: "lin-graph-toolbar" },
      isPop ? buildPopLegend() : buildTreeLegend(model.merges.length > 0),
      el("button", { class: "btn-ghost sm", onclick: () => { viewT = { tx: 40, ty: 40, k: 1 }; applyTransform(); } }, "⤢ reset view")),
    el("div", { class: "lin-graph", id: "lin-graph" }));
  layout.append(left, right);
  root.append(layout);

  if (isPop) drawPopGraph(model, ctx); else drawTreeGraph(model, ctx);
  if (focusHash) centerOnHash(focusHash);
}

// Graph legends, in the house swatch style (cf. .curve-legend). Each line swatch is drawn with the SAME
// CSS class as the real edges, so a legend can never drift from what its graph shows.
function edgeSwatch(cls) {
  const s = svg("svg", { class: "lin-legend-swatch", width: 24, height: 8 });
  s.append(svg("line", { x1: 1, y1: 4, x2: 23, y2: 4, class: cls, fill: "none" }));
  return s;
}

// A merge child has TWO parents, so its swatch shows the convergence: the solid primary-parent edge
// and a dashed merge edge joining into one child node — not a lone dashed line.
function mergeSwatch() {
  const s = svg("svg", { class: "lin-legend-swatch", width: 30, height: 14 });
  s.append(svg("path", { d: "M1,3 C13,3 17,7 23,7", class: "lin-edge", fill: "none" }));
  s.append(svg("path", { d: "M1,11 C13,11 17,7 23,7", class: "lin-edge lin-edge-merge", fill: "none" }));
  s.append(svg("rect", { x: 23, y: 4, width: 6, height: 6, rx: 1.5, class: "lin-box" }));
  return s;
}

function buildPopLegend() {
  return el("div", { class: "lin-legend" },
    el("span", { class: "dim" }, "column = the pool after that round"),
    el("span", { title: "solid edge: a new pool member, linked back to the parent it was mutated from" }, edgeSwatch("lin-edge"), "parent"),
    el("span", { title: "a merge child joins TWO parents: solid = the parent it was mutated from, dashed = the extra parent(s) blended in" }, mergeSwatch(), "merge (2 parents)"),
    el("span", { title: "a genome that stayed in the pool — its life reads as a horizontal lane" }, edgeSwatch("lin-edge-survive"), "survives"),
    el("span", { title: "badges a genome the first round it enters the pool" }, el("span", { class: "lin-legend-new" }, "new"), "entered pool"));
}

// Tree legend (greedy/branching): the story is the champion's chain vs everything else the run tried.
// The merge swatch appears only when the run actually produced a multi-parent child.
function buildTreeLegend(hasMerge) {
  return el("div", { class: "lin-legend" },
    el("span", { title: "the winner's ancestor chain — every edge on the path from the seed to the champion" }, edgeSwatch("lin-edge"), "path to winner"),
    el("span", { title: "everything else the run tried — candidates whose line did not become the winner" }, edgeSwatch("lin-edge lin-edge-off"), "path to a non-winner"),
    hasMerge ? el("span", { title: "a merge child joins TWO parents: solid = the parent it was mutated from, dashed = the extra parent(s) blended in" }, mergeSwatch(), "merge (2 parents)") : null,
    el("span", { title: "the run's final champion" }, el("span", { class: "lin-star" }, "★"), "winner"));
}

// ref_hashes rides the wire as a JSON string (SQLite TEXT); tolerate an already-parsed array too.
export function parseRefs(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
}

// Shared ASCII-column bookkeeping: how many sibling attempts share each round (drives the "· cN" suffix).
function countRounds(attempts) {
  const roundCount = new Map();
  for (const a of attempts) roundCount.set(a.round, (roundCount.get(a.round) || 0) + 1);
  return roundCount;
}

// ── tree model (greedy/branching): every attempt as a node under its actual parent ───────────────
// A genome node per distinct candidate_hash (first-producing attempt wins); a mutate/critic failure is
// a dead leaf hanging off the incumbent it tried to mutate. The champion is the best kept genome
// (bestKept), and onPath is its ancestor chain — the violet path to the winner; everything off it is a
// path to a non-winner. The search can stand PAST the champion: kept ties score a little lower and hang
// off it as grey nodes.
export function buildTreeModel(attempts, baseline = null) {
  const byId = new Map();
  const seed = attempts.find((a) => a.round === 0) || null;
  for (const a of attempts) {
    if (a.candidate_hash) {
      if (!byId.has(a.candidate_hash))
        byId.set(a.candidate_hash, { id: a.candidate_hash, hash: a.candidate_hash, parent: a.parent_hash || null, round: a.round, attempt: a, fail: false });
    } else if (a.note === "mutating") {
      // In-progress placeholder (the row-first 'mutating' card) — not a failure leaf; the timeline
      // card shows it, and the row gains a genome (or a real failure note) when the mutate ends.
    } else {
      const id = `fail-${a.round}-${a.sequence ?? 0}`;
      byId.set(id, { id, hash: null, parent: a.parent_hash || null, round: a.round, attempt: a, fail: true });
    }
  }
  // The no-skill baseline is a standalone card, NOT an ancestor of the seed: a synthetic root with no
  // genome, no parent and no children, laid out above the tree. Only when the run measured it (--floor).
  if (baseline) byId.set("__baseline__", { id: "__baseline__", hash: null, parent: null, round: -1, attempt: null, fail: false, baseline: true });

  const children = new Map();
  const roots = [];
  for (const n of byId.values()) {
    if (n.parent && byId.has(n.parent)) { if (!children.has(n.parent)) children.set(n.parent, []); children.get(n.parent).push(n.id); }
    else roots.push(n.id);
  }
  const bi = roots.indexOf("__baseline__"); // baseline block first, so it lays out above the seed's tree
  if (bi > 0) roots.unshift(...roots.splice(bi, 1));
  const seq = (id) => byId.get(id).attempt?.sequence ?? 0;
  for (const arr of children.values()) arr.sort((x, y) => byId.get(x).round - byId.get(y).round || seq(x) - seq(y));

  const champion = bestKept(attempts);
  const onPath = new Set();
  for (let h = champion; h && byId.has(h) && !onPath.has(h); h = byId.get(h).parent) onPath.add(h);

  // multi-parent (merge) children: a dashed donor→child edge per extra parent that has a node
  const merges = [];
  for (const n of byId.values())
    for (const ref of parseRefs(n.attempt?.ref_hashes))
      if (ref !== n.parent && byId.has(ref)) merges.push({ from: ref, to: n.id });

  return { byId, children, roots, champion, onPath, merges, roundCount: countRounds(attempts), hasBaseline: !!baseline, seedHash: seed?.candidate_hash || null };
}

// Left→right tidy tree: leaves take consecutive rows, a parent centers on its kids.
function layoutTree(model) {
  const { children, roots } = model;
  const pos = new Map();
  let leaf = 0;
  const visit = (id, depth) => {
    const kids = children.get(id) || [];
    if (!kids.length) { pos.set(id, { x: depth * DX, y: leaf * DY }); leaf += 1; return pos.get(id).y; }
    const ys = kids.map((c) => visit(c, depth + 1));
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    pos.set(id, { x: depth * DX, y });
    return y;
  };
  for (const r of roots) visit(r, 0);
  return pos;
}

// Reconstruct the pool per generation, then assign each genome a STABLE lane for its lifetime so survival
// reads horizontally. Returns a fully laid-out model: columns (with positioned cells) + edges.
export function buildPopulationModel(attempts, baseline = null) {
  const attemptByHash = new Map();
  for (const a of attempts) if (a.candidate_hash && !attemptByHash.has(a.candidate_hash)) attemptByHash.set(a.candidate_hash, a);
  const snapshotOfRound = new Map(); // round -> parsed pool_snapshot (rides the last sibling of the round)
  const acceptedOfRound = new Map(); // round -> last accepted {hash,composite} (greedy/branching fallback)
  let maxRound = 0;
  const seed = attempts.find((a) => a.round === 0) || null;
  for (const a of attempts) {
    maxRound = Math.max(maxRound, a.round);
    if (a.pool_snapshot) { try { const p = JSON.parse(a.pool_snapshot); if (Array.isArray(p) && p.length) snapshotOfRound.set(a.round, p); } catch {} }
    if (a.accepted && a.candidate_hash) acceptedOfRound.set(a.round, { hash: a.candidate_hash, composite: a.composite ?? null });
  }
  const hasPools = snapshotOfRound.size > 0;

  // pool[g] = the pool AFTER generation g. gen 0 is the seed alone.
  const pools = [];
  pools[0] = seed?.candidate_hash ? [{ hash: seed.candidate_hash, composite: seed.composite ?? null }] : [];
  for (let g = 1; g <= maxRound; g++) {
    if (snapshotOfRound.has(g)) pools[g] = snapshotOfRound.get(g);                 // population: exact pool
    else if (hasPools) pools[g] = pools[g - 1];                                    // population gap: carry forward
    else pools[g] = acceptedOfRound.has(g) ? [acceptedOfRound.get(g)] : pools[g - 1]; // greedy/branching: lone incumbent
  }

  // Stable lane assignment: survivors keep their lane, evicted lanes are recycled to new entrants.
  const laneOf = new Map();
  const freed = [];
  let nextLane = 0;
  const alloc = () => (freed.length ? freed.sort((a, b) => a - b).shift() : nextLane++);

  const champion = lastChampion(attempts, pools, hasPools);
  const columns = [];
  const cellPos = new Map(); // `${hash}@${g}` -> {x,y}
  let prevSet = new Set();
  for (let g = 0; g <= maxRound; g++) {
    const pool = pools[g] || [];
    const poolSet = new Set(pool.map((m) => m.hash));
    // recycle lanes of genomes that just left the pool
    for (const [h, lane] of [...laneOf]) if (!poolSet.has(h)) { freed.push(lane); laneOf.delete(h); }
    // assign lanes to any new members
    for (const m of pool) if (!laneOf.has(m.hash)) laneOf.set(m.hash, alloc());

    const x = g * COL_W;
    const cells = pool.map((m) => {
      const lane = laneOf.get(m.hash);
      const y = lane * ROW_H;
      cellPos.set(`${m.hash}@${g}`, { x, y });
      const att = attemptByHash.get(m.hash);
      return {
        id: `${m.hash}@${g}`, hash: m.hash, gen: g, lane, x, y,
        composite: m.composite, attempt: att || null,
        isSeed: g === 0 || m.hash === seed?.candidate_hash,
        isNew: !prevSet.has(m.hash),
        isChampion: m.hash === champion,
        isCrossover: parseRefs(att?.ref_hashes).length > 0,
      };
    });
    columns.push({ gen: g, x, cells });
    prevSet = poolSet;
  }

  // Edges. Survival: same hash in consecutive columns. Derivation: a NEW member links back to its parent
  // (solid) and each merge parent (dashed) from that parent's MOST RECENT pool appearance — a merge
  // parent evicted generations ago still connects to its child, so a merge always reads as two parents
  // converging into one node (when both ever held a pool cell).
  const edges = [];
  const link = (fromId, toId, kind) => {
    const p = cellPos.get(fromId), q = cellPos.get(toId);
    if (p && q) edges.push({ x1: p.x + BOX_W, y1: p.y + BOX_H / 2, x2: q.x, y2: q.y + BOX_H / 2, kind });
  };
  const lastSeen = (hash, g) => { for (let i = g; i >= 0; i--) if (cellPos.has(`${hash}@${i}`)) return `${hash}@${i}`; return null; };
  for (let g = 1; g <= maxRound; g++) {
    for (const m of (pools[g] || [])) {
      const inPrev = cellPos.has(`${m.hash}@${g - 1}`);
      if (inPrev) { link(`${m.hash}@${g - 1}`, `${m.hash}@${g}`, "survive"); continue; }
      const att = attemptByHash.get(m.hash);
      if (!att) continue;
      if (att.parent_hash) link(lastSeen(att.parent_hash, g - 1), `${m.hash}@${g}`, "parent");
      for (const ref of parseRefs(att.ref_hashes)) if (ref !== att.parent_hash) link(lastSeen(ref, g - 1), `${m.hash}@${g}`, "merge");
    }
  }

  const height = Math.max(1, nextLane) * ROW_H;
  const width = (maxRound + 1) * COL_W;
  return { columns, edges, cellPos, champion, roundCount: countRounds(attempts), hasBaseline: !!baseline, seedHash: seed?.candidate_hash || null, width, height, maxRound };
}

// Champion — both mirror championAttempt in scripts/champion.js (server-side; not importable here).
// Without pools (greedy/branching): the kept genome with the highest validation composite, the earliest
// on a tie; a run recorded before val_composite existed has nothing to rank and keeps last-kept.
function bestKept(attempts) {
  const kept = attempts.filter((a) => a.accepted && a.candidate_hash);
  if (!kept.length) return null;
  if (kept.some((a) => a.val_composite == null)) return kept[kept.length - 1].candidate_hash;
  return kept.reduce((best, a) => (a.val_composite > best.val_composite ? a : best)).candidate_hash;
}

// With pools (population), "accepted" only means ADMITTED to the pool, so the last-accepted attempt can
// be the pool's worst member; the champion is the FINAL pool's best-composite member.
function lastChampion(attempts, pools, hasPools) {
  const bestOf = (pool) => {
    let best = null;
    for (const m of pool || []) if (m.composite != null && (!best || m.composite > best.composite)) best = m;
    return best?.hash || null;
  };
  if (hasPools) {
    const leader = bestOf(pools[pools.length - 1]);
    if (leader) return leader;
  }
  return bestKept(attempts) ?? bestOf(pools[pools.length - 1]);
}

// ── ASCII lineage (left) — every attempt as a real parent→child TREE. The champion's ancestor chain
// is the trunk (● rows at column 0, connected top-to-bottom); every other candidate hangs off its
// actual parent as an indented ├─/└─ branch, with │ carrying the trunk past branch rows. Depth grows
// only at branch points, never along the trunk, so long runs stay narrow. ──────────────────────────
function failText(a) {
  return String(a?.note || "failed").replace(/^mutate failed:\s*/i, "").replace(/\s*\[see[^\]]*\]/i, "").slice(0, 18);
}

// Pure layout (exported for tests): attempts -> ordered rows of { attempt, prefix }. Prefix strings are
// 2-char units ("├─" "└─" "│ " "  ") so they align in the monospace column. A duplicate-hash attempt
// renders as a leaf under the genome's FIRST producer; unknown-parent attempts root their own tree.
export function buildAsciiRows(attempts, champion) {
  const byHash = new Map(); // candidate_hash -> the attempt that first produced that genome
  for (const a of attempts) if (a.candidate_hash && !byHash.has(a.candidate_hash)) byHash.set(a.candidate_hash, a);
  const kids = new Map(); // owner attempt -> child attempts
  const roots = [];
  for (const a of attempts) {
    const owner = a.parent_hash ? byHash.get(a.parent_hash) : null;
    if (owner && owner !== a) { if (!kids.has(owner)) kids.set(owner, []); kids.get(owner).push(a); }
    else roots.push(a);
  }
  const bySeq = (x, y) => x.round - y.round || (x.sequence ?? 0) - (y.sequence ?? 0);
  for (const c of kids.values()) c.sort(bySeq);
  roots.sort(bySeq);

  // trunk = champion's ancestor chain, seed-first; falls back to the first root when nothing was accepted
  const spine = [];
  const seen = new Set();
  for (let a = champion ? byHash.get(champion) : null; a && !seen.has(a); a = a.parent_hash ? byHash.get(a.parent_hash) : null) { seen.add(a); spine.unshift(a); }
  if (!spine.length && roots.length) spine.push(roots[0]);

  const rows = [];
  const emitted = new Set();
  const tree = (a, prefix, isLast) => { // plain nesting for branch subtrees (shallow: rejects are leaves)
    if (emitted.has(a)) return;
    emitted.add(a);
    rows.push({ attempt: a, prefix: prefix + (isLast ? "└─" : "├─") });
    const c = kids.get(a) || [];
    c.forEach((k, i) => tree(k, prefix + (isLast ? "  " : "│ "), i === c.length - 1));
  };
  spine.forEach((node, i) => {
    if (emitted.has(node)) return;
    emitted.add(node);
    rows.push({ attempt: node, prefix: "●" });
    const next = spine[i + 1] || null;
    const branches = (kids.get(node) || []).filter((k) => k !== next);
    const pass = next ? "│ " : "  "; // the trunk flows past branch rows until its last node
    branches.forEach((b, j) => tree(b, pass, j === branches.length - 1));
  });
  // disconnected trees (unknown parent, self-parent) render after the trunk, each under its own root
  for (const r of roots) {
    if (emitted.has(r)) continue;
    emitted.add(r);
    rows.push({ attempt: r, prefix: "●" });
    const c = kids.get(r) || [];
    c.forEach((k, i) => tree(k, "  ", i === c.length - 1));
  }
  return rows;
}

function buildAscii(model, ctx) {
  const box = el("div", { class: "lineage" });
  const attempts = ctx.store.run?.attempts || [];
  if (!attempts.length) { box.append(el("div", { class: "dim" }, "no rounds yet")); return box; }
  if (model.hasBaseline) {
    box.append(el("div", { class: "lin-row lin-baseline", onclick: () => { focusHash = null; centerOnHash("__baseline__"); openBaselineDrawer(ctx); } },
      el("span", { class: "lin-conn" }, "●"),
      el("span", { class: "lin-rd" }, "baseline"),
      el("span", { class: "lin-x", title: "bare agent — no skill" }, "∅")));
  }
  for (const { attempt: a, prefix } of buildAsciiRows(attempts, model.champion)) {
    const hash = a.candidate_hash;
    const seq = a.sequence ?? 0;
    const isChamp = hash && hash === model.champion;
    const isFail = !hash;
    const multi = (model.roundCount.get(a.round) || 0) > 1;
    box.append(el("div", {
      class: `lin-row${focusHash && focusHash === hash ? " focus" : ""}${isFail ? " fail" : ""}`,
      onclick: () => { if (hash) { focusHash = hash; centerOnHash(hash); } openNodeDrawer(ctx, a.round, seq); },
    },
      el("span", { class: "lin-conn" }, prefix),
      el("span", { class: "lin-rd" }, `round ${dispRound(a.round)}${multi ? ` · c${seq}` : ""}${hash && hash === model.seedHash ? " (seed)" : ""}`),
      isChamp ? el("span", { class: "lin-star", title: "champion" }, "★") : null,
      parseRefs(a.ref_hashes).length ? el("span", { class: "lin-merge-tag", title: `merge — also inherits from ${parseRefs(a.ref_hashes).map((h) => h.slice(0, 8)).join(", ")}` }, "⋈") : null,
      isFail ? el("span", { class: "lin-x", title: a.note || "no genome (mutate/critic failed)" }, `✗ ${failText(a)}`) : null));
  }
  return box;
}

// ── interactive graphs ────────────────────────────────────────────────────────
let gEl = null, svgEl = null;

function drawPopGraph(model, ctx) {
  const host = $("#lin-graph");
  if (!host) return;
  host.innerHTML = "";
  svgEl = svg("svg", { class: "lin-svg" });
  gEl = svg("g", { class: "lin-zoom" });
  const edgeG = svg("g", { class: "lin-edges" });
  gEl.append(edgeG);

  // generation column headers
  const heads = svg("g", { class: "lin-gens" });
  for (const col of model.columns) {
    const t = svg("text", { class: "lin-gen-label", x: col.x + BOX_W / 2, y: -18, "text-anchor": "middle" });
    t.textContent = col.gen === 0 ? `round ${dispRound(0)} (seed)` : `round ${dispRound(col.gen)}`;
    const sz = svg("text", { class: "lin-gen-sub", x: col.x + BOX_W / 2, y: -6, "text-anchor": "middle" });
    sz.textContent = `pool ${col.cells.length}`;
    heads.append(t, sz);
  }
  gEl.append(heads);

  // edges
  for (const e of model.edges) {
    const mx = (e.x1 + e.x2) / 2;
    const cls = e.kind === "survive" ? "lin-edge-survive" : e.kind === "merge" ? "lin-edge lin-edge-merge" : "lin-edge";
    edgeG.append(svg("path", { d: `M${e.x1},${e.y1} C${mx},${e.y1} ${mx},${e.y2} ${e.x2},${e.y2}`, class: cls, fill: "none" }));
  }

  // cells (pool members)
  for (const col of model.columns) {
    for (const c of col.cells) {
      const cls = c.isChampion ? "champ" : c.isSeed ? "seed" : "kept";
      const g = svg("g", { class: `lin-node ${cls}${focusHash && focusHash === c.hash ? " focus" : ""}${c.isNew && c.gen > 0 ? " entrant" : ""}`, transform: `translate(${c.x},${c.y})` });
      g.append(svg("rect", { class: "lin-box", x: 0, y: 0, rx: 7, width: BOX_W, height: BOX_H }));
      const t1 = svg("text", { class: "lin-t1", x: 9, y: 16 });
      t1.textContent = `${c.hash.slice(0, 8)}${c.isChampion ? "  ★" : ""}`;
      const t2 = svg("text", { class: "lin-t2", x: 9, y: 30 });
      t2.textContent = `comp ${c.composite != null ? c.composite.toFixed(3) : "—"}${c.isCrossover ? "  ⋈" : ""}`;
      g.append(t1, t2);
      if (c.isSeed && c.gen === 0) { const b = svg("text", { class: "lin-seed-tag", x: BOX_W - 8, y: 14, "text-anchor": "end" }); b.textContent = "seed"; g.append(b); }
      else if (c.isNew && c.gen > 0) { const b = svg("text", { class: "lin-new", x: BOX_W - 8, y: 14, "text-anchor": "end" }); b.textContent = "new"; g.append(b); }
      g.addEventListener("click", (ev) => { ev.stopPropagation(); openCell(c, ctx, ev); });
      gEl.append(g);
    }
  }

  svgEl.append(gEl);
  host.append(svgEl);
  applyTransform();
  wirePanZoom(host);
}

// Tree graph (greedy/branching): the old lineage tree — every attempt as a card, the seed at the root,
// violet edges tracing the winner's ancestor chain, grey edges for everything else the run tried.
function drawTreeGraph(model, ctx) {
  const host = $("#lin-graph");
  if (!host) return;
  host.innerHTML = "";
  const pos = layoutTree(model);
  treePos = pos;

  svgEl = svg("svg", { class: "lin-svg" });
  gEl = svg("g", { class: "lin-zoom" });
  const edgeG = svg("g", { class: "lin-edges" });
  gEl.append(edgeG);

  const bez = (x1, y1, x2, y2) => { const mx = (x1 + x2) / 2; return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`; };
  // parent → child edges: violet along the champion's ancestor chain, grey everywhere else
  for (const [pid, kids] of model.children) {
    const pp = pos.get(pid);
    if (!pp) continue;
    for (const cid of kids) {
      const cp = pos.get(cid);
      if (!cp) continue;
      const winning = model.onPath.has(pid) && model.onPath.has(cid);
      edgeG.append(svg("path", { d: bez(pp.x + TBOX_W, pp.y + TBOX_H / 2, cp.x, cp.y + TBOX_H / 2), class: winning ? "lin-edge" : "lin-edge lin-edge-off", fill: "none" }));
    }
  }
  // merge donors (dashed)
  for (const m of model.merges) {
    const p = pos.get(m.from), q = pos.get(m.to);
    if (p && q) edgeG.append(svg("path", { d: bez(p.x + TBOX_W, p.y + TBOX_H / 2, q.x, q.y + TBOX_H / 2), class: "lin-edge lin-edge-merge", fill: "none" }));
  }

  for (const [id, p] of pos) {
    const n = model.byId.get(id);
    const a = n.attempt;
    const v = n.baseline ? { vcls: "v-baseline", label: "bare agent — no skill", cls: "baseline" }
      : n.fail ? { vcls: "v-fail", label: "fail", cls: "reject" } : verdict(a);
    const isChamp = n.hash && n.hash === model.champion;
    const multi = (model.roundCount.get(n.round) || 0) > 1;
    const g = svg("g", { class: `lin-node ${v.cls}${focusHash && focusHash === n.hash ? " focus" : ""}${isChamp ? " champ" : ""}`, transform: `translate(${p.x},${p.y})` });
    g.append(svg("rect", { class: "lin-box", x: 0, y: 0, rx: 7, width: TBOX_W, height: TBOX_H }));
    const t1 = svg("text", { class: "lin-t1", x: 9, y: 15 });
    t1.textContent = n.baseline ? "baseline" : `round ${dispRound(n.round)}${multi ? ` · c${a?.sequence ?? 0}` : ""}${isChamp ? "  ★" : ""}`;
    const t2 = svg("text", { class: "lin-t2", x: 9, y: 28 });
    t2.textContent = n.fail ? `✗ ${failText(a)}` : v.label + (parseRefs(a?.ref_hashes).length ? "  ⋈" : "");
    g.append(t1, t2);
    g.append(svg("circle", { class: `lin-dot ${v.vcls}`, cx: TBOX_W - 10, cy: 10, r: 4 }));
    g.addEventListener("click", (e) => { e.stopPropagation(); openTreeNode(n, ctx, e); });
    gEl.append(g);
  }

  svgEl.append(gEl);
  host.append(svgEl);
  applyTransform();
  wirePanZoom(host);
}

function applyTransform() { if (gEl) gEl.setAttribute("transform", `translate(${viewT.tx},${viewT.ty}) scale(${viewT.k})`); }

// Center the view on a genome: its tree node, or (population) the FIRST column it appears in (its birth).
function centerOnHash(hash) {
  const host = $("#lin-graph");
  if (!host || !gEl || !lastModel) return;
  let p = null, bw = BOX_W, bh = BOX_H;
  if (lastMode === "tree") {
    p = treePos.get(hash) || null;
    bw = TBOX_W; bh = TBOX_H;
  } else {
    for (let g = 0; g <= lastModel.maxRound; g++) { const q = lastModel.cellPos.get(`${hash}@${g}`); if (q) { p = q; break; } }
  }
  if (!p) return;
  const r = host.getBoundingClientRect();
  viewT.tx = r.width / 2 - (p.x + bw / 2) * viewT.k;
  viewT.ty = r.height / 2 - (p.y + bh / 2) * viewT.k;
  applyTransform();
}

function wirePanZoom(host) {
  svgEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = host.getBoundingClientRect();
    const cx = e.clientX - r.left, cy = e.clientY - r.top;
    const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const k2 = Math.max(0.25, Math.min(2.5, viewT.k * f));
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

// A pool cell opens the round+sequence that PRODUCED that genome (its birth attempt) in Round Analysis.
function openCell(c, ctx, e) {
  focusHash = c.hash;
  for (const g of document.querySelectorAll(".lin-node")) g.classList.remove("focus");
  e.currentTarget.classList.add("focus");
  const att = c.attempt;
  if (att) openNodeDrawer(ctx, att.round, att.sequence ?? 0);
  else openNodeDrawer(ctx, c.gen, 0);
}

// A tree node opens the attempt it renders (the baseline card opens the baseline drawer).
function openTreeNode(n, ctx, e) {
  focusHash = n.hash;
  for (const g of document.querySelectorAll(".lin-node")) g.classList.remove("focus");
  e.currentTarget.classList.add("focus");
  if (n.baseline) return openBaselineDrawer(ctx);
  openNodeDrawer(ctx, n.attempt.round, n.attempt.sequence ?? 0);
}
