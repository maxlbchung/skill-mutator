// Shared render pieces used by more than one page: the round-node card + its per-stage progress, the
// optimization curve, the task×replicate cell grid, the cell drill-down drawer, and the score table.
// Pure view code — data comes from /api/run/:id (attempts, each with an embedded evaluation rollup).

import { el, svg, api, f4, f2, sd, pct, fmtTokens, fmtUsd, rowCost, scoreColor, shortModel, dispRound } from "./util.js";

// ── verdict + stage derivation ──────────────────────────────────────────────
export function verdict(a) {
  if (a.round === 0) return { cls: "seed", label: "seed", vcls: "v-seed" };
  if (a.accepted === true) return { cls: "kept", label: "kept", vcls: "v-kept" };
  if (a.accepted === false) return { cls: "reject", label: "reject", vcls: "v-reject" };
  return { cls: "running", label: "running", vcls: "v-running" };
}

// A failed round's note is "mutate failed: <reason> [see <file>.mutate.log]" (or "broken reference: …").
// For the compact timeline card, surface the human reason: drop the "mutate failed:" prefix (the verdict
// badge + red card border already say it failed) and the on-disk log pointer (kept verbatim in the drawer
// + as the card's hover title). Falls back to the generic label when there's no note.
export function failNote(note, fallback) {
  if (!note) return fallback;
  const s = note.replace(/^mutate failed:\s*/i, "").replace(/\s*\[see [^\]]+\]\s*$/, "").replace(/:\s*$/, "").trim();
  return s || fallback;
}

export function stages(a) {
  // Aggregate across ALL eval models (multi-model runs) so the card's build/grade counts cover every
  // model's cells equally, not just the first one's. evalSoFar is the mean of the per-model running means.
  // Count SKILL cells only — the no-skill floor's `control` cells (design v3 §4) are baseline work shown on
  // their own card, so counting them here would inflate the denominator and disagree with the popup matrix
  // (skill-only) and evalSoFar (already skill-only). ev.total includes control, so derive total from cells.
  const evs = a.evaluations?.length ? a.evaluations.map((e) => e.rollup).filter(Boolean) : (a.evaluation ? [a.evaluation] : []);
  const cells = evs.flatMap((ev) => ev?.cells ?? []).filter((c) => c.condition !== "control");
  const total = cells.length;
  const count = (pred) => cells.filter(pred).length;
  const built = count((c) => c.status !== "pending" && c.status !== "building");
  const graded = count((c) => c.status === "complete");
  const failed = count((c) => c.status === "failed");
  // For the unified progress bar: grading is an instant deterministic test right after build, so a cell is
  // either DONE (terminal: complete or failed) or ACTIVE (in flight: building/grading) or not started.
  const done = count((c) => c.status === "complete" || c.status === "failed");
  const active = count((c) => c.status === "building" || c.status === "grading");
  const mutateFailed = (a.note || "").startsWith("mutate failed");
  const criticFailed = (a.note || "").startsWith("broken reference");
  const esf = evs.map((ev) => ev?.evalSoFar).filter((v) => v != null && Number.isFinite(v));
  return {
    total, built, graded, failed, done, active,
    evalSoFar: esf.length ? esf.reduce((x, y) => x + y, 0) / esf.length : undefined,
    running: evs.some((ev) => ev?.status === "running") || cells.some((c) => c.status === "building" || c.status === "pending"),
    mutateFailed, criticFailed,
  };
}

// The single unified build/grade progress bar (build and grade are one instant step, so one bar). Two
// stacked fills in the track: a SOLID fill for the cells that are DONE, and a lighter/translucent fill
// extended past it for the cells currently IN PROGRESS; the remaining track is cells not yet started. A
// caption underneath reads "<done>/<total> built[ · <n> running]". Shown only while a round is still
// evaluating — once it's scored, the card swaps this bar out for the eval/comp scores (see nodeCard).
function progressBar(st) {
  const total = st.total || 0;
  const bar = el("div", { class: "pbar" });
  if (total) {
    const donePct = (st.done / total) * 100;
    const activePct = Math.min(100, ((st.done + st.active) / total) * 100);
    bar.append(
      el("div", { class: "pbar-fill active", style: `width:${activePct.toFixed(1)}%` }),
      el("div", { class: "pbar-fill done", style: `width:${donePct.toFixed(1)}%` }));
  }
  const cap = total ? `${st.done}/${total} built${st.active ? ` · ${st.active} running` : ""}` : "waiting to evaluate…";
  return el("div", { class: "pbar-wrap" }, bar, el("div", { class: "pbar-cap" }, cap));
}

// One round node for the timeline. opts: { selected, onClick }.
export function nodeCard(a, { selected = false, onClick } = {}) {
  const v = verdict(a);
  const st = stages(a);
  let headline;
  if (st.mutateFailed) headline = failNote(a.note, "mutate failed");
  else if (st.criticFailed) headline = failNote(a.note, "broken reference — rejected pre-eval");
  else if (st.running && st.total) headline = `${st.graded < st.total ? `grading ${st.graded}/${st.total}` : "scoring"}${st.evalSoFar != null ? ` · eval ${st.evalSoFar.toFixed(2)} so far` : ""}`;
  else headline = a.summary || (a.round === 0 ? "seed genome" : "(no summary)");

  // verdict text only for the states worth flagging (reject / running) — seed & kept are conveyed by
  // the card's top-border colour, so their badges are dropped to reduce clutter.
  const showBadge = v.cls === "reject" || v.cls === "running";
  // On a failure, the full note (incl. the [see …log] pointer) rides along as the headline's hover title.
  const headlineTitle = (st.mutateFailed || st.criticFailed) && a.note ? a.note : null;
  const node = el("div", { class: `node ${v.cls}${selected ? " sel" : ""}`, onclick: onClick },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, `round ${dispRound(a.round)}`), showBadge ? el("span", { class: `node-verdict ${v.vcls}` }, v.label) : null),
    el("div", { class: "node-headline", title: headlineTitle }, headline));

  // The card body is one of three mutually-exclusive states:
  //   • errored     — a mutate failure / broken reference: an error line, no bar (nothing was evaluated).
  //   • scored      — the round has a composite: the eval + comp scores REPLACE the progress bar (once the
  //                   eval is done the bar has served its purpose, so it's dropped, not left sitting full).
  //   • evaluating  — otherwise: the single unified build/grade progress bar.
  if (st.mutateFailed || st.criticFailed) {
    node.append(el("div", { class: "node-error", title: headlineTitle }, "⚠ error — open for details"));
  } else if (a.composite != null) {
    const cell = (k, val, delta, dk) => [el("span", { class: "ns-k" }, k), el("span", { class: `ns-v ${dk}` }, val + (delta != null && a.round !== 0 ? ` (${sd(delta)})` : ""))];
    node.append(el("div", { class: "node-score standalone" },
      ...cell("eval", f4(a.eval), a.d_eval, a.d_eval > 0 ? "delta-pos" : a.d_eval < 0 ? "delta-neg" : ""),
      ...cell("comp", f4(a.composite), a.d_composite, a.d_composite > 0 ? "delta-pos" : a.d_composite < 0 ? "delta-neg" : "")));
  } else {
    node.append(progressBar(st));
  }
  return node;
}

// The standalone no-skill baseline card (design v3 §4 floor): the bare agent with NO skill copied in, on
// the suite, per eval model. It is NOT a round — it sits before round 1 on the timeline and standalone in
// lineage. `baseline` is runDetail.baseline ({ byModel: { <model>: { eval, steps, n } } }) or null.
export function baselineCard(baseline, { onClick } = {}) {
  const models = baseline?.byModel ? Object.keys(baseline.byModel) : [];
  const card = el("div", { class: "node baseline-node", onclick: onClick, title: "no-skill baseline — the bare agent with no skill copied in, measured on the suite" },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, "baseline"), el("span", { class: "node-verdict v-baseline" }, "no skill")),
    el("div", { class: "node-headline" }, "bare agent — no skill"));
  const box = el("div", { class: "baseline-scores" });
  if (!models.length) box.append(el("div", { class: "dim" }, "—"));
  else for (const m of models) {
    const b = baseline.byModel[m];
    box.append(el("div", { class: "baseline-row" },
      models.length > 1 ? el("span", { class: "baseline-m" }, shortModel(m)) : null,
      el("span", { class: "ns-k" }, "eval"), el("span", { class: "ns-v" }, f4(b.eval))));
  }
  card.append(box);
  return card;
}

// The optimization curve — the AVERAGE composite score per round (the gate metric), drawn as a connected
// line. Overlaid on top: the held-out (test-suite) COMPOSITE as STANDALONE points with no connecting line
// (loop.js measures the holdout only at the seed + champion, so it's a sparse scatter, not a series); it
// shows whether the train gains generalize. Both series are composite, so the legend just names the two
// suites. opts = { suite, holdout } supplies those names. onPick(round) fires when a point is clicked; an
// accepted round is a filled dot, a rejected one a hollow dot.
export function curve(attempts, onPick, { suite, holdout } = {}) {
  const W = 600, H = 340, padL = 44, padR = 16, padT = 18, padB = 30, COLOR = "#3b82f6", TEST = "#f59e0b";
  const pts = attempts.filter((a) => a.composite != null);
  const testPts = attempts.filter((a) => a.test_composite != null);
  const card = el("div", { class: "curve-card" });
  if (!pts.length) { card.append(el("div", { class: "empty" }, "no scored rounds yet")); return card; }
  // Both series are composite — the legend distinguishes them by suite name alone. The test series is only
  // advertised once there's actually a held-out point to show.
  const legend = el("div", { class: "curve-legend" },
    el("span", {}, lineSwatch(COLOR), suite || "train"),
    testPts.length ? el("span", {}, diamondSwatch(TEST), holdout || "test") : null);
  const rounds = pts.map((p) => p.round);
  const xs = [...rounds, ...testPts.map((p) => p.round)];
  const xmin = Math.min(...xs), xmax = Math.max(...xs, xmin + 1);
  const vals = [...pts.map((p) => p.composite), ...testPts.map((p) => p.test_composite)].filter((v) => v != null);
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
  for (const r of rounds) { const t = svg("text", { class: "tick", x: X(r), y: H - padB + 14, "text-anchor": "middle" }); t.textContent = dispRound(r); s.append(t); }
  const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p.composite)}`).join(" ");
  s.append(svg("path", { d: path, fill: "none", stroke: COLOR, "stroke-width": 2, opacity: 0.9 }));
  for (const p of pts) {
    const c = svg("circle", { class: "pt", cx: X(p.round), cy: Y(p.composite), r: 3.8, fill: p.accepted ? COLOR : "#0f172a", stroke: COLOR, "stroke-width": 1.5 });
    if (onPick) { c.style.cursor = "pointer"; c.addEventListener("click", () => onPick(p.round)); }
    s.append(c);
  }
  // Held-out composite scatter: points only (no path), a diamond in the test colour so it never reads as
  // part of the train composite line. Clickable to open the same round drawer.
  for (const p of testPts) {
    const d = svg("path", { class: "pt pt-test", d: diamond(X(p.round), Y(p.test_composite), 4.4), fill: TEST, stroke: "#0f172a", "stroke-width": 1 });
    const title = svg("title"); title.textContent = `round ${dispRound(p.round)} — ${holdout || "test"} composite ${f4(p.test_composite)}`; d.append(title);
    if (onPick) { d.style.cursor = "pointer"; d.addEventListener("click", () => onPick(p.round)); }
    s.append(d);
  }
  card.append(legend, s);
  return card;
}

// Legend swatch for the composite series: a short line with a dot, mirroring how it's drawn on the curve.
function lineSwatch(color) {
  const s = svg("svg", { width: 22, height: 10, style: "overflow:visible" });
  s.append(svg("line", { x1: 0, y1: 5, x2: 22, y2: 5, stroke: color, "stroke-width": 2 }));
  s.append(svg("circle", { cx: 11, cy: 5, r: 3, fill: color, stroke: color, "stroke-width": 1 }));
  return s;
}

// Legend swatch for the test-eval series: a diamond, mirroring its scatter marker on the curve.
function diamondSwatch(color) {
  const s = svg("svg", { width: 12, height: 12, style: "overflow:visible" });
  s.append(svg("path", { d: diamond(6, 6, 4.4), fill: color, stroke: "#0f172a", "stroke-width": 1 }));
  return s;
}

// SVG path for a diamond (rotated square) centred at (cx, cy) with half-diagonal r — the test-point marker.
function diamond(cx, cy, r) {
  return `M${cx},${cy - r} L${cx + r},${cy} L${cx},${cy + r} L${cx - r},${cy} Z`;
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
// headers, each inner cell is one (task, replicate) run. No status colour — the glyph alone conveys
// state: blank pending · "…" building/grading · the mean score (0–1) complete · "✗" failed.
// onCell(evalId, cell) fires on click.
export function cellGrid(ev, onCell) {
  // Only the candidate's own cells belong in this matrix. The no-skill floor's `control` cells (design v3
  // §4) share the same (task, replicate) coordinates as the skill cells and are surfaced separately as the
  // baseline card — if left in, they collide with the skill cell in byKey below and (being unscored/pending)
  // blank it out. Keep skill + any unlabelled legacy cells; drop control.
  const cells = ev.cells.filter((c) => c.condition !== "control");
  const tasks = [...new Set(cells.map((c) => c.task))].sort();
  const reps = [...new Set(cells.map((c) => c.replicate))].sort((x, y) => x - y);
  const byKey = new Map(cells.map((c) => [`${c.task}\0${c.replicate}`, c]));
  const wrap = el("div", { class: "cellmx-wrap" });
  const grid = el("div", { class: "cellmx", style: `grid-template-columns: minmax(2.6rem, auto) repeat(${reps.length}, 60px)` });
  grid.append(el("div", { class: "cellmx-corner" }, "task ╲ rep"));
  for (const r of reps) grid.append(el("div", { class: "cellmx-colh" }, `rep ${r}`));
  for (const t of tasks) {
    grid.append(el("div", { class: "cellmx-rowh", title: t }, t));
    for (const r of reps) {
      const c = byKey.get(`${t}\0${r}`) || { task: t, replicate: r, status: "pending" };
      const score = c.total > 0 ? (c.score_sum / c.total).toFixed(2) : "";
      const face = c.status === "failed" ? "✗"
        : c.status === "complete" ? score
        : c.status === "building" || c.status === "grading" ? "…"
        : "";
      grid.append(el("div", { class: "cellmx-cell", title: `${t} · rep ${r} — ${c.status}${score ? ` · score ${score}` : ""}`, onclick: () => onCell(ev.evalId, c) }, face));
    }
  }
  wrap.append(grid);
  return wrap;
}

// Drawer content for one cell drill-down. Leads with the cell's PERSISTED eval values (score, steps,
// cost, the full token breakdown — the numbers that actually make up this cell's contribution to the
// eval), which live in the DB row and survive even when on-disk artifacts are gone; then the live build
// stream / eval fields / result.json / eval.log when those files are present.
export async function cellDrawerNodes(evalId, c, { onBack, pricing } = {}) {
  const d = await api(`/api/cell/${evalId}/${c.condition || "skill"}/${c.task}/${c.replicate}`);
  const row = d.row || {};
  const cond = d.condition || c.condition || "skill";
  const nodes = [];
  nodes.push(el("h3", {}, `cell ${c.task} · rep ${c.replicate}`));
  nodes.push(el("div", { class: "sub" }, `${cond} · ${shortModel(d.model)}${d.suite ? ` · ${d.suite}${d.split ? " / " + d.split : ""}` : ""} · status ${row.status || "?"}`));

  // ── Metrics — the values that make up this cell's eval (from the DB row, files-independent) ──
  const score = row.total > 0 ? row.score_sum / row.total : null;
  const totalTokens = (row.input_tokens || 0) + (row.cache_creation_tokens || 0) + (row.cache_read_tokens || 0) + (row.output_tokens || 0);
  const cost = rowCost(row, pricing);
  const hasMetrics = score != null || row.steps != null || row.output_tokens != null || totalTokens > 0;
  if (hasMetrics) {
    const stat = (k, v, color) => el("tr", {}, el("td", {}, k), el("td", { class: "mono", style: color ? `color:${color}` : "" }, v));
    const mt = el("table", { class: "kvtable" },
      stat("score", score == null ? "—" : `${f4(score)}  (${pct(score)})`, scoreColor(score)),
      stat("raw score", row.total > 0 ? `${f2(row.score_sum)} / ${row.total} fields` : "—"),
      stat("steps (tool calls)", row.steps ?? "—"),
      stat("cost (weighted)", cost == null ? "—" : fmtUsd(cost)),
      stat("input tokens", fmtTokens(row.input_tokens)),
      stat("cache-create tokens", fmtTokens(row.cache_creation_tokens)),
      stat("cache-read tokens", fmtTokens(row.cache_read_tokens)),
      stat("output tokens", fmtTokens(row.output_tokens)),
      stat("total tokens", fmtTokens(totalTokens)));
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Metrics"), mt));
  }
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
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Eval fields"), t));
  }
  if (d.result) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "result.json"), el("pre", { class: "log" }, d.result)));
  if (d.evalLog) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "eval.log (failure detail)"), el("pre", { class: "log" }, d.evalLog)));
  if (!hasMetrics && !d.stream && !d.tests?.length && !d.result) nodes.push(el("div", { class: "empty" }, "no data yet (cell not started, or pruned)"));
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
    a.candidate_hash ? el("button", { class: "btn-ghost sm", onclick: () => { ctx.go("run", { run: ctx.store.runId, round: a.round }); ctx.closeDrawer(); } }, "Detailed analysis →") : null,
    a.candidate_hash ? el("button", { class: "btn-ghost sm", onclick: () => { ctx.go("lineage", { run: ctx.store.runId, focus: a.candidate_hash }); ctx.closeDrawer(); } }, "Lineage") : null);
  const nodes = [
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, a.round === 0 ? "Round 1 (seed)" : `Round ${dispRound(a.round)}`),
        el("span", { class: `badge ${v.vcls}` }, v.label),
        a.candidate_hash ? null : el("span", { class: "dr-hash" }, "(no genome)")),
      actions),
  ];
  const isFail = (a.note || "").startsWith("mutate failed") || (a.note || "").startsWith("broken reference");
  // A successful (or seed) round: show the change summary/reasoning. A non-failure note (rare) rides along.
  if (a.summary || a.reasoning || (a.note && !isFail)) {
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Mutation"),
      el("div", { class: "reason" },
        a.summary ? el("div", { class: "summary" }, a.summary) : null,
        a.reasoning ? el("div", {}, a.reasoning) : null,
        (a.note && !isFail) ? el("div", { style: "color:#fcd34d;margin-top:.4rem" }, failNote(a.note, a.note)) : null)));
  }
  // A failed round: the reason (cleaned of the "mutate failed:" prefix + the on-disk pointer) followed by
  // the actual transcript, loaded straight from disk into the drawer — no "see the log file" dead-end.
  if (isFail) {
    const pre = el("pre", { class: "log" }, "loading transcript…");
    nodes.push(el("div", { class: "dr-section" },
      el("h4", {}, "Failure"),
      el("div", { class: "reason", style: "color:#fcd34d;margin-bottom:.6rem" }, failNote(a.note, "mutation failed")),
      el("h4", {}, "Transcript"),
      pre));
    api(`/api/mutate-log/${a.round}`)
      .then((d) => { pre.textContent = d?.text || "(no transcript on disk for this round)"; })
      .catch(() => { pre.textContent = "(no transcript on disk for this round)"; });
  }
  if (a.composite != null) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Score & verdict"), scoreGrid(a)));
  // Per-model cell grids: one labelled matrix per model the RUN evaluates — not just the ones with a rollup
  // so far. Multi-model runs evaluate models one after another, so mid-run a model can still be pending; we
  // render every run model (with a placeholder for any not evaluated yet) so the count always matches the run.
  const run = ctx.store.run?.run;
  const runModels = run?.models ? run.models.split(",") : (run?.model ? [run.model] : []);
  const byModel = new Map((a.evaluations || []).map((e) => [e.model, e.rollup]));
  if (!byModel.size && a.evaluation) byModel.set(a.evaluation.model, a.evaluation);
  const models = runModels.length ? runModels : [...byModel.keys()];
  if (a.candidate_hash && models.length) {
    const sec = el("div", { class: "dr-section" }, el("h4", {}, "Cells (task × replicate)"));
    for (const model of models) {
      const rollup = byModel.get(model);
      if (models.length > 1) sec.append(el("div", { class: "cells-model-h" }, shortModel(model)));
      sec.append(rollup
        ? cellGrid(rollup, (evalId, c) => openCellDrawer(ctx, evalId, c, round))
        : el("div", { class: "empty" }, "not evaluated for this model yet."));
    }
    nodes.push(sec);
  }
  ctx.openDrawer(nodes, () => openNodeDrawer(ctx, round));
}

export async function openCellDrawer(ctx, evalId, c, round) {
  // clear the drawer's reopen hook synchronously (before the fetch) so a live poll can't revert this
  ctx.openDrawer([el("div", { class: "empty" }, "loading cell…")], null);
  const nodes = await cellDrawerNodes(evalId, c, { pricing: ctx.store.cfg?.pricing, onBack: round != null ? () => openNodeDrawer(ctx, round) : () => ctx.closeDrawer() });
  ctx.openDrawer(nodes, null);
}
