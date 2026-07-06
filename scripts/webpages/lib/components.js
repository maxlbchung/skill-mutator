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

export function stages(a, modelCount = 1) {
  // Aggregate across ALL eval models (multi-model runs) so the card's build/grade counts cover every
  // model's cells equally, not just the first one's. evalSoFar is the mean of the per-model running means.
  // Count SKILL cells only — the no-skill floor's `control` cells (design v3 §4) are baseline work shown on
  // their own card, so counting them here would inflate the denominator and disagree with the popup matrix
  // (skill-only) and evalSoFar (already skill-only). ev.total includes control, so derive total from cells.
  const evs = a.evaluations?.length ? a.evaluations.map((e) => e.rollup).filter(Boolean) : (a.evaluation ? [a.evaluation] : []);
  const perModel = evs.map((ev) => (ev?.cells ?? []).filter((c) => c.condition !== "control"));
  const cells = perModel.flat();
  // Models are evaluated one after another, so a not-yet-started model has no rollup (and no cells) yet.
  // Size the denominator to the whole run — cells-per-model × the run's model count — so the progress bar
  // spans ALL models from the start instead of refilling from zero when the next model's eval begins.
  const grid = Math.max(0, ...perModel.map((cs) => cs.length));
  const total = Math.max(cells.length, grid * Math.max(modelCount, evs.length));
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
    running: evs.some((ev) => ev?.status === "running") || cells.some((c) => c.status === "building" || c.status === "pending")
      || (a.composite == null && !mutateFailed && !criticFailed && evs.length < modelCount),
    mutateFailed, criticFailed,
  };
}

// The single unified build/grade progress bar (build and grade are one instant step, so one bar). Two
// stacked fills in the track: a SOLID fill for the cells that are DONE, and a lighter/translucent fill
// extended past it for the cells currently IN PROGRESS; the remaining track is cells not yet started. A
// caption underneath reads "<done>/<total> built[ · <n> running]". Shown only while a round is still
// evaluating — once it's scored, the card swaps this bar out for the eval/comp scores (see nodeCard).
export function progressBar(st, label) {
  const total = st.total || 0;
  const bar = el("div", { class: "pbar" });
  if (total) {
    const donePct = (st.done / total) * 100;
    const activePct = Math.min(100, ((st.done + st.active) / total) * 100);
    bar.append(
      el("div", { class: "pbar-fill active", style: `width:${activePct.toFixed(1)}%` }),
      el("div", { class: "pbar-fill done", style: `width:${donePct.toFixed(1)}%` }));
  }
  const cap = total ? `${label ? label + " " : ""}${st.done}/${total} built${st.active ? ` · ${st.active} running` : ""}` : `${label ? label + " — " : ""}waiting to evaluate…`;
  return el("div", { class: "pbar-wrap" }, bar, el("div", { class: "pbar-cap" }, cap));
}

// One round node for the mutation timeline. opts: { selected, onClick, modelCount } — modelCount is how
// many eval models the RUN evaluates, so the progress bar spans all of them (see stages). Test-suite
// measurements live on their OWN timeline (the test strip under this one), never folded into round cards.
export function nodeCard(a, { selected = false, onClick, modelCount = 1 } = {}) {
  const v = verdict(a);
  const st = stages(a, modelCount);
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
// the suite, per eval model. It is NOT a round — it sits before round 1 on the timeline; in lineage it
// lives inside the tree as the seed's antecedent. `baseline` is runDetail.baseline
// ({ byModel: { <model>: { eval, cost, steps, n, composite, rollup } }, eval, composite }) or null.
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

// The baseline drawer: the no-skill floor in detail — per-model control scores (eval / composite /
// steps over the completed control cells, the composite seed-normalized exactly like the round curve)
// and each model's control task×replicate matrix (click a cell → its drill-down, back returns here).
// Reads ctx.store.run.baseline, so a live poll's reopen hook keeps it fresh.
export function openBaselineDrawer(ctx) {
  const b = ctx.store.run?.baseline;
  if (!b) return;
  const models = Object.keys(b.byModel ?? {});
  const nodes = [
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, "No-skill baseline"),
        el("span", { class: "badge v-baseline" }, "no skill"))),
    el("div", { class: "sub" }, "the bare agent with NO skill copied in, measured once on the train suite — the floor every round should clear (report only)"),
  ];
  const grid = el("div", { class: "score-grid bl" },
    el("span", { class: "h" }, ""), el("span", { class: "h" }, "eval"), el("span", { class: "h" }, "comp"),
    el("span", { class: "h" }, "steps"), el("span", { class: "h" }, "cells"));
  for (const m of models) {
    const v = b.byModel[m];
    grid.append(el("span", {}, shortModel(m)),
      el("span", { class: "mono" }, f4(v.eval)), el("span", { class: "mono" }, f4(v.composite)),
      el("span", { class: "mono" }, v.steps != null ? f2(v.steps) : "—"), el("span", { class: "mono" }, String(v.n ?? "—")));
  }
  nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Scores (control cells, per model)"), grid));
  const sec = el("div", { class: "dr-section" }, el("h4", {}, "Cells (task × replicate — control)"));
  for (const m of models) {
    const rollup = b.byModel[m]?.rollup;
    if (models.length > 1) sec.append(el("div", { class: "cells-model-h" }, shortModel(m)));
    sec.append(rollup
      ? cellGrid(rollup, (evalId, c) => openCellDrawer(ctx, evalId, c, null, () => openBaselineDrawer(ctx)), { condition: "control" })
      : el("div", { class: "empty" }, "no control cells for this model."));
  }
  nodes.push(sec);
  ctx.openDrawer(nodes, () => openBaselineDrawer(ctx));
}

// ── the test timeline (on-demand test runs) ──────────────────────────────────
// Progress of ONE test run's measurement across every run model. A model whose evaluation hasn't
// been opened yet contributes a full grid of not-started cells (grid = the largest rollup seen so far),
// so the bar never resets when the next model's eval begins — the same sizing rule as stages().
export function testStages(g, modelCount = 1) {
  const perEval = (g.evaluations ?? []).map((e) => e.rollup).filter(Boolean)
    .map((r) => (r.cells ?? []).filter((c) => c.condition !== "control"));
  const cells = perEval.flat();
  const grid = Math.max(0, ...perEval.map((cs) => cs.length));
  const slots = Math.max(modelCount, 1);
  const total = Math.max(cells.length, grid * slots);
  const count = (pred) => cells.filter(pred).length;
  const done = count((c) => c.status === "complete" || c.status === "failed");
  const active = count((c) => c.status === "building" || c.status === "grading");
  const complete = perEval.length >= slots && total > 0 && done >= total && g.test?.eval != null;
  return { total, done, active, complete };
}

// One card of the test timeline: test #seq — the then-champion (round R) measured on a chosen suite.
// Mirrors nodeCard's three states: failed → error line; scored → test eval/comp beside the champion's
// train scores; measuring → live progress bar. Appended left-to-right in click order (seq).
export function testCard(t, { onClick, modelCount = 1 } = {}) {
  const st = testStages(t, modelCount);
  const failed = t.status === "failed";
  const scored = st.complete || (t.status === "complete" && t.test?.composite != null);
  const node = el("div", { class: `node test-node ${failed ? "reject" : scored ? "kept" : "running"}`, onclick: onClick },
    el("div", { class: "node-head" },
      el("span", { class: "node-round" }, `test ${t.seq}`),
      el("span", { class: `node-verdict ${failed ? "v-reject" : scored ? "v-kept" : "v-running"}` }, failed ? "failed" : scored ? "done" : "testing")),
    el("div", { class: "node-headline", title: `champion of round ${dispRound(t.round)} on ${t.suite}${t.replicates != null ? ` at ${t.replicates} replicate${t.replicates === 1 ? "" : "s"} per task` : ""}` },
      `${t.suite} · champion @ round ${dispRound(t.round)}${t.replicates != null ? ` · ${t.replicates}×` : ""}`));
  if (failed) {
    node.append(el("div", { class: "node-error" }, "⚠ test failed — open for details"));
  } else if (scored) {
    const cell = (k, val) => [el("span", { class: "ns-k" }, k), el("span", { class: "ns-v" }, val)];
    node.append(el("div", { class: "node-score standalone" },
      ...cell("t·eval", f4(t.test.eval)),
      ...cell("t·comp", f4(t.test.composite)),
      ...(t.train ? [...cell("eval", f4(t.train.eval)), ...cell("comp", f4(t.train.composite))] : [])));
  } else {
    node.append(progressBar(st, "test"));
  }
  return node;
}

// The test-run drawer: what was tested (champion round + genome), the test-vs-train scores, and the
// per-model test cell matrices with drill-down. Reads ctx.store.run.testRuns so the live poll's reopen
// hook keeps a RUNNING test's cells animating.
export function openTestDrawer(ctx, seq) {
  const t = (ctx.store.run?.testRuns ?? []).find((x) => x.seq === seq);
  if (!t) return;
  const run = ctx.store.run?.run;
  const nodes = [
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, `Test ${t.seq} — ${t.suite}`),
        el("span", { class: `badge ${t.status === "failed" ? "v-reject" : t.status === "complete" ? "v-kept" : "v-running"}` }, t.status)),
      el("div", { class: "dr-actions-top" },
        t.hash ? el("button", { class: "btn-ghost sm", onclick: () => { ctx.go("run", { run: ctx.store.runId, round: t.round, split: "test" }); ctx.closeDrawer(); } }, "Detailed analysis →") : null)),
    el("div", { class: "sub" }, `the champion of round ${dispRound(t.round)} (${(t.hash || "").slice(0, 12)}) measured on ${t.suite}${t.replicates != null ? ` at ${t.replicates} replicate${t.replicates === 1 ? "" : "s"} per task` : ""} — on demand, never part of the optimization`),
  ];
  if (t.test?.composite != null || t.train) {
    const grid = el("div", { class: "score-grid" },
      el("span", { class: "h" }, ""), el("span", { class: "h" }, "test"), el("span", { class: "h" }, "train"));
    for (const k of ["eval", "composite"]) {
      grid.append(el("span", {}, k),
        el("span", { class: "mono" }, f4(t.test?.[k])),
        el("span", { class: "mono" }, f4(t.train?.[k])));
    }
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Scores (test vs the champion's train)"), grid));
  }
  const runModels = run?.models ? run.models.split(",") : (run?.model ? [run.model] : []);
  const byModel = new Map((t.evaluations || []).map((e) => [e.model, e.rollup]));
  const models = runModels.length ? runModels : [...byModel.keys()];
  if (models.length) {
    const sec = el("div", { class: "dr-section" }, el("h4", {}, `Cells (task × replicate — ${t.suite})`));
    for (const model of models) {
      const rollup = byModel.get(model);
      if (models.length > 1) sec.append(el("div", { class: "cells-model-h" }, shortModel(model)));
      sec.append(rollup
        ? cellGrid(rollup, (evalId, c) => openCellDrawer(ctx, evalId, c, null, () => openTestDrawer(ctx, seq)))
        : el("div", { class: "empty" }, "not measured for this model yet."));
    }
    nodes.push(sec);
  }
  ctx.openDrawer(nodes, () => openTestDrawer(ctx, seq));
}

// The optimization curve — the AVERAGE composite score per round (the gate metric), drawn as a connected
// line. Overlaid on top: each on-demand TEST RUN's composite as STANDALONE points with no connecting line
// (tests are user-triggered per champion, so it's a sparse scatter, not a series); it shows whether the
// train gains generalize. When the run measured the no-skill floor (--floor), its cross-model average
// composite is drawn as a flat DOTTED line — the genome-independent reference every round should clear.
// All series are composite, so the legend just names them. opts = { suite, tests, baseline } supplies the
// train suite name + runDetail.testRuns + runDetail.baseline. onPick(round) fires when a point is clicked;
// an accepted round is a filled dot, a rejected one a hollow dot.
export function curve(attempts, onPick, { suite, tests, baseline } = {}) {
  const W = 600, H = 340, padL = 44, padR = 16, padT = 18, padB = 30, COLOR = "#3b82f6", TEST = "#f59e0b", FLOOR = "#94a3b8";
  const pts = attempts.filter((a) => a.composite != null);
  // One diamond per (round, suite, replicates) with a settled composite — two test runs of the same
  // champion+suite+reps share one evaluation, so duplicates collapse; a re-test at a DIFFERENT replicate
  // count is a distinct measurement and keeps its own point.
  const testMap = new Map();
  for (const t of tests ?? []) {
    if (t.round == null || t.test?.composite == null) continue;
    testMap.set(`${t.round}|${t.suite}|${t.replicates ?? ""}`, { round: t.round, suite: t.suite, composite: t.test.composite });
  }
  const testPts = [...testMap.values()];
  const floor = baseline?.composite != null && Number.isFinite(baseline.composite) ? baseline.composite : null;
  const card = el("div", { class: "curve-card" });
  if (!pts.length) { card.append(el("div", { class: "empty" }, "no scored rounds yet")); return card; }
  // All series are composite — the legend distinguishes them by name alone. The test / baseline series
  // are only advertised once there's actually something to show.
  const testSuites = [...new Set(testPts.map((p) => p.suite))];
  const legend = el("div", { class: "curve-legend" },
    el("span", {}, lineSwatch(COLOR), suite || "train"),
    testPts.length ? el("span", {}, diamondSwatch(TEST), `test (${testSuites.join(", ")})`) : null,
    floor != null ? el("span", {}, dashSwatch(FLOOR), "no skill") : null);
  const rounds = pts.map((p) => p.round);
  const xs = [...rounds, ...testPts.map((p) => p.round)];
  const xmin = Math.min(...xs), xmax = Math.max(...xs, xmin + 1);
  const vals = [...pts.map((p) => p.composite), ...testPts.map((p) => p.composite), ...(floor != null ? [floor] : [])].filter((v) => v != null);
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
  // No-skill floor: a flat dotted line across the plot (genome-independent, so no x dependence). Drawn
  // before the round line so the curve reads on top of it.
  if (floor != null) {
    const fl = svg("line", { class: "curve-floor", x1: padL, y1: Y(floor), x2: W - padR, y2: Y(floor), stroke: FLOOR, "stroke-width": 1.5, "stroke-dasharray": "2 5", "stroke-linecap": "round", opacity: 0.9 });
    const title = svg("title"); title.textContent = `no-skill baseline — composite ${f4(floor)} (bare agent, averaged across models)`; fl.append(title);
    s.append(fl);
  }
  const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p.composite)}`).join(" ");
  s.append(svg("path", { d: path, fill: "none", stroke: COLOR, "stroke-width": 2, opacity: 0.9 }));
  for (const p of pts) {
    const c = svg("circle", { class: "pt", cx: X(p.round), cy: Y(p.composite), r: 3.8, fill: p.accepted ? COLOR : "#0f172a", stroke: COLOR, "stroke-width": 1.5 });
    if (onPick) { c.style.cursor = "pointer"; c.addEventListener("click", () => onPick(p.round)); }
    s.append(c);
  }
  // Test-run composite scatter: points only (no path), a diamond in the test colour so it never reads as
  // part of the train composite line. Clickable to open the same round drawer.
  for (const p of testPts) {
    const d = svg("path", { class: "pt pt-test", d: diamond(X(p.round), Y(p.composite), 4.4), fill: TEST, stroke: "#0f172a", "stroke-width": 1 });
    const title = svg("title"); title.textContent = `round ${dispRound(p.round)} — ${p.suite || "test"} composite ${f4(p.composite)}`; d.append(title);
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

// Legend swatch for the no-skill floor: a short dotted line, mirroring how it's drawn on the curve.
function dashSwatch(color) {
  const s = svg("svg", { width: 22, height: 10, style: "overflow:visible" });
  s.append(svg("line", { x1: 0, y1: 5, x2: 22, y2: 5, stroke: color, "stroke-width": 1.5, "stroke-dasharray": "2 5", "stroke-linecap": "round" }));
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
// onCell(evalId, cell) fires on click. opts.condition picks which cells: the default keeps skill + any
// unlabelled legacy cells; "control" shows ONLY the no-skill floor's control cells (the baseline drawer).
export function cellGrid(ev, onCell, { condition = "skill" } = {}) {
  // Only one condition's cells belong in a matrix. The no-skill floor's `control` cells (design v3 §4)
  // share the same (task, replicate) coordinates as the skill cells — if mixed, they collide in byKey
  // below and (being unscored/pending) blank the skill cell out.
  const cells = ev.cells.filter((c) => (condition === "control" ? c.condition === "control" : c.condition !== "control"));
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
      const c = byKey.get(`${t}\0${r}`) || { task: t, replicate: r, status: "pending", ...(condition === "control" ? { condition: "control" } : {}) };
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
  // Train cells only — test-suite measurements live on the test timeline (testCard/openTestDrawer),
  // never folded into a round's drawer.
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

export async function openCellDrawer(ctx, evalId, c, round, onBack) {
  // clear the drawer's reopen hook synchronously (before the fetch) so a live poll can't revert this
  ctx.openDrawer([el("div", { class: "empty" }, "loading cell…")], null);
  const back = onBack ?? (round != null ? () => openNodeDrawer(ctx, round) : () => ctx.closeDrawer());
  const nodes = await cellDrawerNodes(evalId, c, { pricing: ctx.store.cfg?.pricing, onBack: back });
  ctx.openDrawer(nodes, null);
}

// ── v4 formula block builder ─────────────────────────────────────────────────
// The launch drawer's replacement for the wCost/wSteps inputs. The user assembles a linear
// combination of {eval, cost, steps}, each with a coefficient and a "normalize / seed" toggle. The
// live preview line renders the SAME prose the mutator agent will read (proseFor equivalent), so
// what you see is what the agent sees. .getFormula() returns the tree; .isValid() gates the Start
// button. Default state = today's composite (defaultCompositeFrom(cfg.score)) → an untouched drawer
// produces the exact current run id.

const METRICS = ["eval", "cost", "steps"];

// Mirror of formulas.js proseFor — kept in the browser bundle so the preview doesn't need a fetch.
function proseForClient(formula) {
  const parts = [];
  for (const t of (formula?.terms ?? [])) {
    if (!METRICS.includes(t.metric)) continue;
    const c = Number(t.coefficient);
    if (c === 0) continue;
    const abs = Math.abs(c);
    const sign = c > 0 ? (parts.length ? " + " : "") : (parts.length ? " − " : "−");
    const mag = abs === 1 ? "" : `${abs.toFixed(abs < 0.01 ? 4 : 2)}·`;
    const term = t.normalize === "seed" ? `(${t.metric} / seed ${t.metric})` : t.metric;
    parts.push(`${sign}${mag}${term}`);
  }
  return parts.length ? parts.join("") : "(empty formula)";
}

export function formulaBuilder({ initial } = {}) {
  // Copy so we own it; default to the composite triple if no initial state was passed.
  let terms = Array.isArray(initial?.terms) && initial.terms.length
    ? initial.terms.map((t) => ({ metric: t.metric, coefficient: Number(t.coefficient), normalize: t.normalize }))
    : [
        { metric: "eval",  coefficient:  1.0, normalize: "none" },
        { metric: "cost",  coefficient: -0.1, normalize: "seed" },
        { metric: "steps", coefficient: -0.02, normalize: "seed" },
      ];

  const preview = el("div", { class: "fb-preview" });
  const list = el("div", { class: "fb-list" });
  const addRow = el("div", { class: "fb-add" });
  const status = el("div", { class: "fb-status" });

  function rebuild() {
    list.innerHTML = "";
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      const metricSel = el("select", { class: "fb-metric" },
        ...METRICS.map((m) => el("option", { value: m, ...(m === t.metric ? { selected: "" } : {}) }, m)));
      metricSel.addEventListener("change", () => { terms[i].metric = metricSel.value; refresh(); });
      const coefIn = el("input", { class: "fb-coef", type: "number", step: "0.01", value: String(t.coefficient) });
      coefIn.addEventListener("input", () => { const v = Number(coefIn.value); if (Number.isFinite(v)) { terms[i].coefficient = v; refresh(); } });
      const normSel = el("select", { class: "fb-norm" },
        el("option", { value: "none", ...(t.normalize === "none" ? { selected: "" } : {}) }, "raw"),
        el("option", { value: "seed", ...(t.normalize === "seed" ? { selected: "" } : {}) }, "/ seed"));
      normSel.addEventListener("change", () => { terms[i].normalize = normSel.value; refresh(); });
      const rm = el("button", { class: "fb-rm", type: "button", onclick: () => { terms.splice(i, 1); rebuild(); refresh(); } }, "×");
      list.append(el("div", { class: "fb-row" }, metricSel, el("span", { class: "fb-x" }, "×"), coefIn, normSel, rm));
    }
    // Add-term dropdown: only offers metrics that aren't already in the list (v4 is linear; adding
    // the same metric twice doesn't add expressiveness).
    addRow.innerHTML = "";
    const used = new Set(terms.map((t) => t.metric));
    const remaining = METRICS.filter((m) => !used.has(m));
    if (remaining.length) {
      const sel = el("select", { class: "fb-addsel" }, el("option", { value: "" }, "+ add term…"), ...remaining.map((m) => el("option", { value: m }, m)));
      sel.addEventListener("change", () => {
        if (!sel.value) return;
        const defaults = { eval: { c: 1.0, n: "none" }, cost: { c: -0.1, n: "seed" }, steps: { c: -0.02, n: "seed" } };
        const d = defaults[sel.value];
        terms.push({ metric: sel.value, coefficient: d.c, normalize: d.n });
        rebuild(); refresh();
      });
      addRow.append(sel);
    }
  }
  function refresh() {
    preview.textContent = `preview: ${proseForClient({ terms })}`;
    const nonzero = terms.some((t) => Number(t.coefficient) !== 0);
    status.textContent = nonzero ? "" : "at least one coefficient must be non-zero";
    status.className = "fb-status" + (nonzero ? "" : " err");
  }
  rebuild(); refresh();

  const root = el("div", { class: "fb" },
    el("div", { class: "fb-head" }, el("span", { class: "lf-label" }, "score formula")),
    list, addRow, preview, status);

  return {
    root,
    getFormula() { return { terms: terms.map((t) => ({ metric: t.metric, coefficient: Number(t.coefficient), normalize: t.normalize })) }; },
    isValid() { return terms.length > 0 && terms.some((t) => Number(t.coefficient) !== 0) && terms.every((t) => METRICS.includes(t.metric) && Number.isFinite(Number(t.coefficient))); },
  };
}

// ── v4 strategy sub-form ─────────────────────────────────────────────────────
// The launcher's per-strategy tuning block. Choosing a strategy in the picker swaps in the
// matching field set (branching → width, crossover → parent2, population → pool/children/rate);
// greedy has no options and hides the block. .getOpts() returns the current values as a JSON-ready
// object; the launcher folds it into --strategy-opts.

export function strategyOptions() {
  const fields = {};
  function num(id, val, min, max, step = "1") {
    const inp = el("input", { type: "number", value: String(val), min: String(min), max: String(max ?? ""), step });
    fields[id] = inp;
    return inp;
  }
  const branchingRow = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "width (K candidates / round)"), num("width", 3, 1, 12)),
    el("div", { class: "lf-hint" }, "K mutate + K evaluate calls per round"));
  const crossoverRow = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "second parent"),
      (() => {
        const sel = el("select", {},
          el("option", { value: "top-2", selected: "" }, "top-2 (second-best kept)"),
          el("option", { value: "random-kept" }, "random kept"),
          el("option", { value: "last-rejected" }, "last rejected"));
        fields.parent2 = sel;
        return sel;
      })()),
    el("div", { class: "lf-hint" }, "the mutator receives both parents and combines them"));
  const popRow = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "pool (N)"), num("pool", 4, 1, 20)),
    el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "children (M)"), num("children", 2, 1, 8)));
  const popRow2 = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "crossover rate (0–1)"),
      (() => { const inp = el("input", { type: "number", value: "0.5", min: "0", max: "1", step: "0.05" }); fields.crossoverRate = inp; return inp; })()),
    el("div", { class: "lf-hint" }, "M mutate + M evaluate per generation"));

  const wraps = {
    greedy: el("div", {}),
    branching: el("div", { class: "lf-reveal" }, branchingRow),
    crossover: el("div", { class: "lf-reveal" }, crossoverRow),
    population: el("div", { class: "lf-reveal" }, popRow, popRow2),
  };
  const root = el("div", { class: "lf-strategy-opts" });
  let current = "greedy";
  function show(strategy) {
    current = strategy;
    root.innerHTML = "";
    root.append(wraps[strategy] ?? wraps.greedy);
  }
  show("greedy");

  return {
    root,
    show,
    getOpts() {
      const numv = (k) => { const v = Number(fields[k]?.value); return Number.isFinite(v) ? v : undefined; };
      if (current === "branching") return { width: numv("width") ?? 3 };
      if (current === "crossover") return { parent2: fields.parent2?.value ?? "top-2" };
      if (current === "population") return {
        pool: numv("pool") ?? 4,
        children: numv("children") ?? 2,
        crossoverRate: numv("crossoverRate") ?? 0.5,
      };
      return {};
    },
  };
}
