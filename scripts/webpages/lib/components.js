// Shared render pieces used by more than one page: the round-node card + its per-stage progress, the
// optimization curve, the task×replicate cell grid, the cell drill-down drawer, and the score table.
// Pure view code — data comes from /api/run/:id (attempts, each with an embedded evaluation rollup).

import { el, svg, api, f4, sd, fmtTokens } from "./util.js";

// ── verdict + stage derivation ──────────────────────────────────────────────
export function verdict(a) {
  if (a.round === 0) return { cls: "seed", label: "seed", vcls: "v-seed" };
  if (a.accepted === true) return { cls: "kept", label: "kept", vcls: "v-kept" };
  if (a.accepted === false) return { cls: "reject", label: "reject", vcls: "v-reject" };
  return { cls: "running", label: "running", vcls: "v-running" };
}

export function stages(a) {
  const ev = a.evaluation;
  const cells = ev?.cells ?? [];
  const total = ev?.total ?? 0;
  const count = (pred) => cells.filter(pred).length;
  const built = count((c) => c.status !== "pending" && c.status !== "building");
  const graded = count((c) => c.status === "complete");
  const failed = count((c) => c.status === "failed");
  const mutateFailed = (a.note || "").startsWith("mutate failed");
  const criticFailed = (a.note || "").startsWith("broken reference");
  return {
    total, built, graded, failed,
    evalSoFar: ev?.evalSoFar,
    running: ev?.status === "running" || cells.some((c) => c.status === "building" || c.status === "pending"),
    mutateFailed, criticFailed,
  };
}

function stageRow(name, fillClass, frac, valText) {
  return el("div", { class: "stage" },
    el("span", { class: "stage-name" }, name),
    el("div", { class: "stage-bar" }, el("div", { class: `stage-fill ${fillClass}`, style: `width:${Math.round((frac || 0) * 100)}%` })),
    el("span", { class: "stage-val" }, valText));
}

// One round node for the timeline. opts: { selected, onClick }.
export function nodeCard(a, { selected = false, onClick } = {}) {
  const v = verdict(a);
  const st = stages(a);
  const hash = a.candidate_hash ? a.candidate_hash.slice(0, 10) : "—";
  let headline;
  if (st.mutateFailed) headline = "mutate failed";
  else if (st.criticFailed) headline = "broken reference — rejected pre-eval";
  else if (st.running && st.total) headline = `${st.graded < st.total ? `grading ${st.graded}/${st.total}` : "scoring"}${st.evalSoFar != null ? ` · eval ${st.evalSoFar.toFixed(2)} so far` : ""}`;
  else headline = a.summary || (a.round === 0 ? "seed genome" : "(no summary)");

  // verdict text only for the states worth flagging (reject / running) — seed & kept are conveyed by
  // the card's top-border colour, so their badges are dropped to reduce clutter.
  const showBadge = v.cls === "reject" || v.cls === "running";
  const node = el("div", { class: `node ${v.cls}${selected ? " sel" : ""}`, onclick: onClick },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, `round ${a.round}`), showBadge ? el("span", { class: `node-verdict ${v.vcls}` }, v.label) : null),
    el("div", { class: "node-hash mono" }, hash),
    el("div", { class: "node-headline" }, headline));

  const box = el("div", { class: "stages" });
  box.append(stageRow("mutate", st.mutateFailed ? "fail" : "complete", 1, st.mutateFailed ? "fail" : "ok"));
  box.append(stageRow("critic", st.criticFailed ? "fail" : "complete", 1, st.criticFailed ? "fail" : a.candidate_hash ? "pass" : "—"));
  if (st.total) {
    box.append(stageRow("build", "building", st.built / st.total, `${st.built}/${st.total}`));
    box.append(stageRow("grade", "grading", st.graded / st.total, `${st.graded}/${st.total}`));
  } else {
    box.append(stageRow("build", "pending", 0, "—"));
    box.append(stageRow("grade", "pending", 0, "—"));
  }
  node.append(box);

  if (a.composite != null) {
    const cell = (k, val, delta, dk) => [el("span", { class: "ns-k" }, k), el("span", { class: `ns-v ${dk}` }, val + (delta != null && a.round !== 0 ? ` (${sd(delta)})` : ""))];
    node.append(el("div", { class: "node-score" },
      ...cell("eval", f4(a.eval), a.d_eval, a.d_eval > 0 ? "delta-pos" : a.d_eval < 0 ? "delta-neg" : ""),
      ...cell("comp", f4(a.composite), a.d_composite, a.d_composite > 0 ? "delta-pos" : a.d_composite < 0 ? "delta-neg" : "")));
  }
  return node;
}

// The optimization curve (composite + eval per round). onPick(round) fires when a point is clicked.
export function curve(attempts, onPick) {
  const W = 1000, H = 240, padL = 44, padR = 16, padT = 16, padB = 28;
  const pts = attempts.filter((a) => a.composite != null);
  const card = el("div", { class: "curve-card" },
    el("div", { class: "curve-legend" },
      el("span", {}, el("i", { class: "lg-dot", style: "background:#3b82f6" }), "composite"),
      el("span", {}, el("i", { class: "lg-dot", style: "background:#22c55e" }), "eval")));
  if (!pts.length) { card.append(el("div", { class: "empty" }, "no scored rounds yet")); return card; }
  const rounds = pts.map((p) => p.round);
  const xmin = Math.min(...rounds), xmax = Math.max(...rounds, xmin + 1);
  const vals = pts.flatMap((p) => [p.composite, p.eval]).filter((v) => v != null);
  let ymin = Math.min(...vals), ymax = Math.max(...vals);
  const pad = (ymax - ymin) * 0.12 || 0.05; ymin -= pad; ymax += pad;
  const X = (r) => padL + ((r - xmin) / (xmax - xmin || 1)) * (W - padL - padR);
  const Y = (v) => padT + (1 - (v - ymin) / (ymax - ymin || 1)) * (H - padT - padB);
  const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "curve" });
  for (let i = 0; i <= 4; i++) {
    const v = ymin + (i / 4) * (ymax - ymin); const y = Y(v);
    s.append(svg("line", { class: "grid", x1: padL, y1: y, x2: W - padR, y2: y }));
    const t = svg("text", { class: "tick", x: padL - 6, y: y + 3, "text-anchor": "end" }); t.textContent = v.toFixed(2); s.append(t);
  }
  s.append(svg("line", { class: "axis", x1: padL, y1: padT, x2: padL, y2: H - padB }));
  for (const r of rounds) { const t = svg("text", { class: "tick", x: X(r), y: H - padB + 14, "text-anchor": "middle" }); t.textContent = r; s.append(t); }
  const series = (key, color) => {
    const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p[key])}`).join(" ");
    s.append(svg("path", { d: path, fill: "none", stroke: color, "stroke-width": 2, opacity: 0.9 }));
    for (const p of pts) {
      const c = svg("circle", { class: "pt", cx: X(p.round), cy: Y(p[key]), r: 3.5, fill: p.accepted ? color : "#0f172a", stroke: color, "stroke-width": 1.5 });
      if (onPick) { c.style.cursor = "pointer"; c.addEventListener("click", () => onPick(p.round)); }
      s.append(c);
    }
  };
  series("composite", "#3b82f6");
  series("eval", "#22c55e");
  card.append(s);
  return card;
}

// The score & verdict table for a round (vs the incumbent it was compared against).
export function scoreGrid(a) {
  const grid = el("div", { class: "score-grid" },
    el("span", { class: "h" }, ""), el("span", { class: "h" }, "value"), el("span", { class: "h" }, "Δ vs incumbent"));
  for (const k of ["eval", "cost", "steps", "composite"]) {
    grid.append(el("span", {}, k), el("span", { class: "mono" }, f4(a[k])),
      el("span", { class: `mono ${a["d_" + k] > 0 ? "delta-pos" : a["d_" + k] < 0 ? "delta-neg" : ""}` }, a.round === 0 ? "—" : sd(a["d_" + k])));
  }
  return grid;
}

// The task×replicate matrix for an evaluation rollup: tasks are ROW headers, replicates are COLUMN
// headers, each inner cell is one (task, replicate) run — colour = status, number = mean score (0–1).
// onCell(evalId, cell) fires on click. A caption + status legend make clear what a cell is.
const STATUS_SW = { pending: "#64748b", building: "#3b82f6", grading: "#f59e0b", complete: "#22c55e", failed: "#ef4444" };
export function cellGrid(ev, onCell) {
  const tasks = [...new Set(ev.cells.map((c) => c.task))].sort();
  const reps = [...new Set(ev.cells.map((c) => c.replicate))].sort((x, y) => x - y);
  const byKey = new Map(ev.cells.map((c) => [`${c.task}\0${c.replicate}`, c]));
  const wrap = el("div", { class: "cellmx-wrap" });
  wrap.append(el("div", { class: "cellmx-cap" }, "Each cell is one run of a task (a replicate). Colour = status; number = mean score (0–1). Click to drill into the build stream / grader / logs."));
  wrap.append(el("div", { class: "grid-legend" },
    ...["pending", "building", "grading", "complete", "failed"].map((s) => el("span", {}, el("i", { class: "lg-sw", style: `background:${STATUS_SW[s]}` }), s))));
  const grid = el("div", { class: "cellmx", style: `grid-template-columns: minmax(2.6rem, auto) repeat(${reps.length}, 60px)` });
  grid.append(el("div", { class: "cellmx-corner" }, "task ╲ rep"));
  for (const r of reps) grid.append(el("div", { class: "cellmx-colh" }, `rep ${r}`));
  for (const t of tasks) {
    grid.append(el("div", { class: "cellmx-rowh", title: t }, t));
    for (const r of reps) {
      const c = byKey.get(`${t}\0${r}`) || { task: t, replicate: r, status: "pending" };
      const score = c.total > 0 ? (c.score_sum / c.total).toFixed(2) : "";
      const face = c.status === "failed" ? "✗" : c.status === "complete" || c.status === "grading" ? score : c.status === "building" ? "…" : "·";
      grid.append(el("div", { class: `cellmx-cell ${c.status}`, title: `${t} · rep ${r} — ${c.status}${score ? ` · score ${score}` : ""}`, onclick: () => onCell(ev.evalId, c) }, face));
    }
  }
  wrap.append(grid);
  return wrap;
}

// Drawer content for one cell drill-down (live stream / grader tests / result.json / eval.log).
export async function cellDrawerNodes(evalId, c, { onBack } = {}) {
  const d = await api(`/api/cell/${evalId}/${c.condition || "skill"}/${c.task}/${c.replicate}`);
  const nodes = [];
  nodes.push(el("h3", {}, `cell ${c.task} · rep ${c.replicate}`));
  nodes.push(el("div", { class: "sub" }, `status ${d.row?.status || "?"}`));
  if (d.stream) {
    const s = d.stream;
    const t = el("table", { class: "kvtable" });
    const rows = { steps: s.steps, "input tokens": s.input, "cache-create": s.cacheCreation, "cache-read": s.cacheRead, "output tokens": s.output, "result seen": String(s.resultSeen), failed: String(s.failed) };
    for (const [k, v] of Object.entries(rows)) t.append(el("tr", {}, el("td", {}, k), el("td", {}, String(v))));
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Build stream (live)"), t));
  }
  if (d.tests?.length) {
    const t = el("table", { class: "kvtable" });
    for (const x of d.tests) t.append(el("tr", {}, el("td", {}, x.name), el("td", {}, Number(x.score).toFixed(3))));
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Grader tests"), t));
  }
  if (d.result) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "result.json"), el("pre", { class: "log" }, d.result)));
  if (d.evalLog) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "eval.log (failure detail)"), el("pre", { class: "log" }, d.evalLog)));
  if (!d.stream && !d.tests?.length && !d.result) nodes.push(el("div", { class: "empty" }, "no artifacts yet (cell not started, or pruned)"));
  if (onBack) nodes.push(el("button", { class: "btn-ghost", style: "margin-top:1rem", onclick: onBack }, "← back"));
  return nodes;
}

// ── the round popup, shared by Home and Lineage (identical content) ───────────
// Action buttons grouped at the top-right; then title + verdict, the mutation, the score & verdict,
// and the cell matrix (click a cell → its drill-down, with a back button to this popup).
export function openNodeDrawer(ctx, round) {
  const a = ctx.store.run?.attempts?.find((x) => x.round === round);
  if (!a) return;
  const v = verdict(a);
  const actions = el("div", { class: "dr-actions-top" },
    a.candidate_hash ? el("button", { class: "btn-primary sm", onclick: () => ctx.go("run", { run: ctx.store.runId, round: a.round }) }, "Detailed analysis →") : null,
    a.candidate_hash ? el("button", { class: "btn-ghost sm", onclick: () => ctx.go("lineage", { run: ctx.store.runId, focus: a.candidate_hash }) }, "Lineage") : null);
  const nodes = [
    el("div", { class: "dr-top" }, actions),
    el("div", { class: "dr-title" }, el("h3", {}, `Round ${a.round}`), el("span", { class: `badge ${v.vcls}` }, v.label)),
    el("div", { class: "sub mono" }, a.candidate_hash ? a.candidate_hash.slice(0, 28) : "(no genome)"),
  ];
  if (a.summary || a.reasoning || a.note) {
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Mutation"),
      el("div", { class: "reason" },
        a.summary ? el("div", { class: "summary" }, a.summary) : null,
        a.reasoning ? el("div", {}, a.reasoning) : null,
        a.note ? el("div", { style: "color:#fcd34d;margin-top:.4rem" }, "note: " + a.note) : null)));
  }
  if (a.composite != null) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Score & verdict"), scoreGrid(a)));
  if (a.evaluation) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Cells (task × replicate)"), cellGrid(a.evaluation, (evalId, c) => openCellDrawer(ctx, evalId, c, round))));
  ctx.openDrawer(nodes, () => openNodeDrawer(ctx, round));
}

export async function openCellDrawer(ctx, evalId, c, round) {
  // clear the drawer's reopen hook synchronously (before the fetch) so a live poll can't revert this
  ctx.openDrawer([el("div", { class: "empty" }, "loading cell…")], null);
  const nodes = await cellDrawerNodes(evalId, c, { onBack: round != null ? () => openNodeDrawer(ctx, round) : () => ctx.closeDrawer() });
  ctx.openDrawer(nodes, null);
}
