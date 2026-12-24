// Shared render pieces used by more than one page: the round-node card + its per-stage progress, the
// optimization curve, the task×replicate cell grid, the cell drill-down drawer, and the score table.
// Pure view code — data comes from /api/run/:id (attempts, each with an embedded evaluation rollup).

import { el, svg, api, apiPost, f4, f2, sd, pct, fmtTokens, fmtUsd, rowCost, scoreColor, shortModel, dispRound, helpIcon } from "./util.js";
import { representative } from "./siblings.js";

// ── inline run-name editor (Home rows/cards + Dashboard title card) ───────────
// The run's user-given display name plus a pencil toggle that swaps in a text input (Enter saves,
// Esc cancels, empty clears back to unnamed). Names persist on the run row (runs.display_name — pure
// display metadata, never part of run identity). Rendered inside clickable rows/cards, so every
// interaction stops propagation; ctx.reload() after a save repaints every surface the name rides on
// (rows, pickers, title). opts.pencilOnly drops the name span (for surfaces that already show the
// name, e.g. the Dashboard title) — leaving just the ✎ to rename.
export function runNameEditor(ctx, run, opts = {}) {
  const wrap = el("span", { class: "rn", onclick: (e) => e.stopPropagation() });
  const view = () => {
    wrap.innerHTML = "";
    // pencilOnly: the name is already shown elsewhere (e.g. the Dashboard title), so render just the ✎.
    // Append only real nodes — native .append(null) stringifies to a literal "null" text node.
    if (!opts.pencilOnly && run.name) wrap.append(el("span", { class: "rn-name", title: "run name" }, run.name));
    wrap.append(el("button", {
      class: "rn-btn",
      title: run.name ? "rename this run" : "name this run",
      onclick: (e) => { e.stopPropagation(); edit(); },
    }, "✎"));
  };
  const edit = () => {
    wrap.innerHTML = "";
    const input = el("input", { class: "rn-input", type: "text", maxlength: "80", placeholder: "run name", value: run.name || "" });
    const status = el("span", { class: "rn-status" });
    const save = async () => {
      const name = input.value.trim();
      if (name === (run.name || "")) return view(); // unchanged — just close
      status.textContent = "…"; status.title = "";
      try {
        const res = await apiPost(`/api/run/${encodeURIComponent(run.id)}/name`, { name });
        if (!res.ok) throw new Error(res.error || "failed");
        run.name = res.name; // keep this card's copy fresh until the reload repaints
        view();
        ctx.reload();
      } catch (err) {
        // Most likely a stale server (this SPA is fresh from disk; the endpoint needs a restart).
        status.textContent = "✗"; status.title = String(err?.message || err);
        input.focus();
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") save();
      else if (e.key === "Escape") view();
    });
    wrap.append(input,
      el("button", { class: "rn-btn", title: "save", onclick: (e) => { e.stopPropagation(); save(); } }, "✓"),
      el("button", { class: "rn-btn", title: "cancel", onclick: (e) => { e.stopPropagation(); view(); } }, "✕"),
      status);
    input.focus(); input.select();
  };
  view();
  return wrap;
}

// ── verdict + stage derivation ──────────────────────────────────────────────
// The gate writes its reading into the attempt's note ("verdict WIN|TIE|LOSS", strategies/gate.js); the
// labels mirror attemptLabel there (the static server only serves webpages/). A branching loser ("not
// selected: …") is REJECTED too. Any other row without a verdict (older run, z = 0, failed candidate)
// shows plain kept / reject. `cls` stays kept/reject either way.
export function verdict(a) {
  if (a.round === 0) return { cls: "seed", label: "seed", vcls: "v-seed" };
  const gate = /\bverdict (WIN|TIE|LOSS)\b/.exec(a.note ?? "")?.[1] ?? null;
  if (a.accepted === true) {
    if (gate === "WIN") return { cls: "kept", label: "win", vcls: "v-kept", gate };
    if (gate === "TIE") return { cls: "kept", label: "tie (kept)", vcls: "v-tie", gate };
    return { cls: "kept", label: "kept", vcls: "v-kept", gate };
  }
  if (a.accepted === false) return { cls: "reject", label: gate || /\bnot selected: /.test(a.note ?? "") ? "rejected" : "reject", vcls: "v-reject", gate };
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
  // VALIDATION cells (a.val — the auto-run gate eval, runs with --val) are the round's work too, so they
  // fold into the same bar: total/done/active span train + validation. a.val is null on val-less runs
  // (and on an old server), so this degrades to the train-only bar byte-for-byte.
  const evs = a.evaluations?.length ? a.evaluations.map((e) => e.rollup).filter(Boolean) : (a.evaluation ? [a.evaluation] : []);
  const valEvs = (a.val?.evaluations ?? []).map((e) => e.rollup).filter(Boolean);
  // Models are evaluated one after another, so a not-yet-started model has no rollup (and no cells) yet.
  // Size each suite's denominator to the whole run — cells-per-model × the run's model count — so the
  // progress bar spans ALL models from the start instead of refilling when the next model's eval begins.
  const suiteSet = (set) => {
    const perModel = set.map((ev) => (ev?.cells ?? []).filter((c) => c.condition !== "control"));
    const cs = perModel.flat();
    const grid = Math.max(0, ...perModel.map((x) => x.length));
    return { cells: cs, total: Math.max(cs.length, grid * Math.max(modelCount, set.length)) };
  };
  const train = suiteSet(evs);
  const vald = suiteSet(valEvs); // empty set → total 0: no phantom denominator on val-less runs
  const cells = [...train.cells, ...vald.cells];
  const total = train.total + vald.total;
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
  // "Running" is the EVAL ROW's word, never the cells': a settled ('complete'/'partial') eval with
  // stray building/pending cell rows is historical damage, not live work — trusting the cells here is
  // what made crashed rounds read "still running" forever. A round settled without scores (accepted
  // false + no composite: a mutate/critic/eval-incomplete reject) is done, not waiting on a model.
  // The last clause: on a val-gated run a SCORED attempt whose validation eval hasn't opened yet is
  // still mid-round (the seed writes its train scores BEFORE its val eval starts — row-first means the
  // val rows appear a beat later), so the card must keep its bar instead of flashing scores for a tick.
  // But ONLY while the round is still live (accepted == null): once the gate has run (accepted set) the
  // round is DONE, so it must show its scores — never sit forever on a full "N/N built" bar because the
  // val eval rows couldn't be matched (e.g. a suite_id/replicates mismatch leaves valEvs empty).
  const settledUnscored = a.accepted === false && a.composite == null;
  return {
    total, built, graded, failed, done, active,
    evalSoFar: esf.length ? esf.reduce((x, y) => x + y, 0) / esf.length : undefined,
    partial: [...evs, ...valEvs].some((ev) => ev?.status === "partial"),
    running: [...evs, ...valEvs].some((ev) => ev?.status === "running")
      || (a.composite == null && !mutateFailed && !criticFailed && !settledUnscored && evs.length < modelCount)
      || (a.accepted == null && a.composite != null && !!a.val && !valEvs.length),
    mutateFailed, criticFailed,
  };
}

// One-line warning for an evaluation that settled with failed cells ('partial', or failures inside a
// legacy 'complete' row): its means cover only the completed cells, and the failed cells re-run on
// the next request for that genome+suite. Returns null when there is nothing to warn about — in
// particular while the eval row is still RUNNING (a mid-run 'failed' cell is retried when the eval
// settles, so flagging it early cries wolf). Counts are scoped to the condition the caller displays
// (same rule as cellGrid): the default keeps skill + unlabelled legacy cells; "control" keeps only
// the no-skill floor's cells. The raw rollup byStatus/total span BOTH conditions (the floor's control
// cells ride inside the seed's train eval), so using them here would blame a skill grid for control
// failures and quote a baseline+round combined total.
export function partialWarn(rollup, { cls = "cell-warn", condition = "skill" } = {}) {
  if (!rollup || rollup.status === "running") return null;
  const cells = (rollup.cells ?? []).filter((c) => (condition === "control" ? c.condition === "control" : c.condition !== "control"));
  const failed = cells.filter((c) => c.status === "failed").length;
  if (!failed) return null;
  const complete = cells.filter((c) => c.status === "complete").length;
  return el("div", { class: cls, title: "the evaluation settled with failures — its failed cells re-run on the next request for this genome+suite" },
    `⚠ partial evaluation — ${failed} of ${cells.length} cell(s) failed; scores cover the ${complete} completed cell(s) only`);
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
export function nodeCard(a, { selected = false, onClick, modelCount = 1, label = null, compact = false } = {}) {
  const v = verdict(a);
  const st = stages(a, modelCount);
  // The mutate-phase placeholder (row-first: the loop opens the card the moment the mutator starts;
  // the row is REPLACEd with the real attempt when the mutate ends, morphing this into the normal
  // evaluating card) — so there is always a visible card for whatever the run is doing.
  const mutating = !a.candidate_hash && a.note === "mutating";
  let headline;
  if (mutating) headline = "the mutator agent is editing the skill…";
  else if (st.mutateFailed) headline = failNote(a.note, "mutate failed");
  else if (st.criticFailed) headline = failNote(a.note, "broken reference — rejected pre-eval");
  else if (st.running && st.total) headline = `${st.graded < st.total ? `grading ${st.graded}/${st.total}` : "scoring"}${st.evalSoFar != null ? ` · eval ${st.evalSoFar.toFixed(2)} so far` : ""}`;
  else headline = a.summary || (a.round === 0 ? "seed genome" : "(no summary)");

  // verdict text only for the states worth flagging: reject / running / mutating, and WIN vs TIE on a kept
  // round (the green border alone would pass a tie off as progress). Seed and plain kept go by the border.
  const showBadge = v.cls === "reject" || v.cls === "running" || (v.cls === "kept" && !!v.gate);
  // On a failure, the full note (incl. the [see …log] pointer) rides along as the headline's hover title.
  const headlineTitle = (st.mutateFailed || st.criticFailed) && a.note ? a.note : null;
  const node = el("div", { class: `node ${v.cls}${selected ? " sel" : ""}${compact ? " compact" : ""}`, onclick: onClick },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, label ?? `round ${dispRound(a.round)}`), showBadge ? el("span", { class: `node-verdict ${v.vcls}` }, mutating ? "mutating" : v.label) : null),
    el("div", { class: "node-headline", title: headlineTitle }, headline));

  // The card body is one of these mutually-exclusive states:
  //   • errored     — a mutate failure / broken reference: an error line, no bar (nothing was evaluated).
  //   • scored      — the round has a score (a train composite, OR — for candidates rejected on the
  //                   validation gate before their train eval runs, since train evals are deferred to
  //                   validation-selected candidates — just a validation score) AND every eval it opened
  //                   has settled: the scores REPLACE the progress bar (once the eval is done the bar has
  //                   served its purpose, so it's dropped, not left sitting full). The !running guard
  //                   matters: a composite can exist while cells are still building (the seed writes its
  //                   train scores BEFORE its validation eval runs), and scores must never show before the
  //                   round's cells finish — the bar stays until completion. With a validation suite the
  //                   scores render as a small labelled train/val TABLE; without one, the classic layout.
  //   • unscored    — a SETTLED round (the gate ran) that produced no score at all: a terminal note, never
  //                   a live bar.
  //   • evaluating  — otherwise: the single unified build/grade progress bar.
  const hasScore = a.composite != null || (a.val && a.val.eval != null);
  if (st.mutateFailed || st.criticFailed) {
    node.append(el("div", { class: "node-error", title: headlineTitle }, "⚠ error — open for details"));
  } else if (mutating) {
    // Indeterminate shimmer — there is no denominator while the agent writes; the card flips to the
    // real build/grade bar the moment the mutate ends and the row gains its candidate.
    node.append(el("div", { class: "pbar-wrap" },
      el("div", { class: "pbar" }, el("div", { class: "pbar-fill mutating" })),
      el("div", { class: "pbar-cap" }, "mutating — open for the live transcript")));
  } else if (hasScore && !st.running) {
    const dcls = (d) => (d > 0 ? "delta-pos" : d < 0 ? "delta-neg" : "");
    if (a.val && a.val.eval != null) {
      const sv = (val, delta) => el("span", { class: `nst-v ${dcls(delta)}` }, f4(val) + (delta != null && a.round !== 0 ? ` (${sd(delta)})` : ""));
      node.append(el("div", { class: "node-score-table" },
        el("span", {}, ""), el("span", { class: "nst-h" }, "eval"), el("span", { class: "nst-h" }, "comp"),
        el("span", { class: "nst-k" }, "train"), sv(a.eval, a.d_eval), sv(a.composite, a.d_composite),
        el("span", { class: "nst-k", title: a.val.suiteId ? `validation suite ${a.val.suiteId} — the KEEP/REJECT gate` : "validation suite — the KEEP/REJECT gate" }, "val"),
        sv(a.val.eval, a.val.d_eval), sv(a.val.composite, a.val.d_composite)));
    } else {
      const cell = (k, val, delta, dk) => [el("span", { class: "ns-k" }, k), el("span", { class: `ns-v ${dk}` }, val + (delta != null && a.round !== 0 ? ` (${sd(delta)})` : ""))];
      node.append(el("div", { class: "node-score standalone" },
        ...cell("eval", f4(a.eval), a.d_eval, dcls(a.d_eval)),
        ...cell("comp", f4(a.composite), a.d_composite, dcls(a.d_composite))));
    }
  } else if (a.accepted != null && !st.running) {
    // Settled (the gate ran) but nothing scored — a reject that produced no train or validation score.
    // Show a terminal note; a done round must never sit on a live progress bar.
    node.append(el("div", { class: "node-headline dim" }, "not scored"));
  } else {
    node.append(progressBar(st));
  }
  // A settled round whose eval kept failed SKILL cells: the scores above are means over the completed
  // cells only (the eval row is 'partial' and self-heals on the genome's next request) — say so. Keyed
  // on st.failed (skill-only), not st.partial: an eval can be 'partial' purely from the no-skill
  // floor's control-cell failures, which belong on the baseline card, not this round's.
  if (!st.running && !st.mutateFailed && !st.criticFailed && st.failed > 0) {
    node.append(el("div", { class: "node-warn", title: "the evaluation settled with failed cells; scores are means over the completed cells only" },
      `⚠ ${st.failed} cell(s) failed — partial eval`));
  }
  return node;
}

// A multi-candidate round (branching K-fanout / population M-children): one cluster showing the round
// label + a candidate summary, then a sub-card PER sibling (c0, c1, …). Before this, a round rendered a
// single card and the last-written sibling clobbered the others — so a round that KEPT c0 but had c1 time
// out displayed as "timed out / rejected", contradicting the detail page (which kept the first sibling).
// Clustering shows both, so the timeline is honest and clicking any sibling opens exactly that one.
const ROLE_SHORT = { "mut-child": "mut", "cross-child": "cross", candidate: "cand" };
export function clusterCard(group, { selectedSeq = null, onPick, modelCount = 1 } = {}) {
  const { round, siblings } = group;
  const kept = siblings.filter((s) => s.accepted === true).length;
  const failed = siblings.filter((s) => (s.note || "").startsWith("mutate failed") || (s.note || "").startsWith("broken reference")).length;
  const summary = [`${siblings.length} candidates`];
  if (kept) summary.push(`${kept} kept`);
  if (failed) summary.push(`${failed} failed`);
  const cluster = el("div", { class: "node-cluster" },
    el("div", { class: "cluster-head" },
      el("span", { class: "node-round" }, `round ${dispRound(round)}`),
      el("span", { class: "cluster-sum" }, summary.join(" · "))));
  const list = el("div", { class: "cluster-siblings" });
  for (const s of siblings) {
    const seq = s.sequence ?? 0;
    const role = ROLE_SHORT[s.strategy_role] || null;
    list.append(nodeCard(s, {
      selected: selectedSeq === seq,
      onClick: () => onPick && onPick(round, seq),
      modelCount,
      compact: true,
      label: `c${seq}${role ? ` · ${role}` : ""}`,
    }));
  }
  cluster.append(list);
  return cluster;
}

// The standalone solve-phase card: the MUTATOR model demonstrating every train task bare (no skill)
// BEFORE round 1 — the run's first work, so the timeline must show it live (before this card, a fresh
// run with solve on sat on "no rounds yet" for the whole phase and looked dead). `solve` is
// runDetail.solve ({ status: 'running'|'complete'|'aborted', tasks: [{task, best, attempts, cost}],
// totalCost }) — solution rows land per solve PASS (not per task), so while running the bar is the
// same indeterminate shimmer as a mutate (no honest denominator); the launch card's console tail
// carries the live per-task lines. Settled: demonstrations count + mean best + mutator spend.
// `runRunning` is the RUN row's word — a killed loop leaves solve_status stuck at 'running', so a
// "running" phase on a not-running run renders as INTERRUPTED (resumable), never as live work.
export function solveCard(solve, { onClick, runRunning = true } = {}) {
  const live = solve.status === "running" && runRunning;
  const interrupted = solve.status === "running" && !runRunning;
  const aborted = solve.status === "aborted";
  const n = solve.tasks?.length ?? 0;
  const bests = (solve.tasks ?? []).map((t) => t.best).filter((b) => b != null && Number.isFinite(b));
  const meanBest = bests.length ? bests.reduce((x, y) => x + y, 0) / bests.length : null;
  const card = el("div", { class: `node solve-node${aborted ? " reject" : ""}`, onclick: onClick,
    title: "solve phase — the mutator model demonstrates every train task bare (no skill) before round 1; every briefing distills from these demonstrations" },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, "solve"),
      el("span", { class: `node-verdict ${aborted ? "v-reject" : live ? "v-running" : interrupted ? "v-baseline" : "v-kept"}` },
        aborted ? "aborted" : live ? "solving" : interrupted ? "interrupted" : "done")),
    el("div", { class: "node-headline" }, live
      ? "the mutator is demonstrating the train tasks bare…"
      : interrupted ? "phase interrupted — resume the run to continue"
      : aborted ? "mutator below the solve threshold — run aborted"
      : `expert demonstrations — ${n} task(s)`));
  if (live) {
    card.append(el("div", { class: "pbar-wrap" },
      el("div", { class: "pbar" }, el("div", { class: "pbar-fill mutating" })),
      el("div", { class: "pbar-cap" }, n ? `${n} task(s) graded so far · ${fmtUsd(solve.totalCost)}` : "solving — open for details")));
  } else if (aborted) {
    card.append(el("div", { class: "node-error" }, "⚠ aborted — open for details"));
  } else {
    card.append(el("div", { class: "node-score standalone" },
      el("span", { class: "ns-k" }, "mean best"), el("span", { class: "ns-v" }, meanBest != null ? f2(meanBest) : "—"),
      el("span", { class: "ns-k" }, "spend"), el("span", { class: "ns-v" }, fmtUsd(solve.totalCost))));
  }
  return card;
}

// The solve-phase drawer: status + the per-task demonstration table (best score, attempts, mutator
// spend). Reads ctx.store.run.solve, so the live poll's reopen hook keeps a running phase fresh —
// all content is synchronous store data, so the rebuild is flash-free by construction.
export function openSolveDrawer(ctx) {
  const s = ctx.store.run?.solve;
  if (!s) return;
  // Same interrupted rule as solveCard: solve_status stuck 'running' on a not-running run = killed loop.
  const running = s.status === "running" && ctx.store.run?.run?.status === "running";
  const interrupted = s.status === "running" && !running;
  const nodes = [
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, "Solve phase — expert demonstrations"),
        el("span", { class: `badge ${s.status === "aborted" ? "v-reject" : running ? "v-running" : interrupted ? "v-baseline" : "v-kept"}` },
          interrupted ? "interrupted" : (s.status ?? "?")))),
    el("div", { class: "sub" }, "the MUTATOR model solves every train task once, bare (no skill), before round 1 — every briefing distills from these demonstrations. Run-scoped and report-only: measured once, never part of the optimization."),
  ];
  if (!s.tasks?.length) {
    nodes.push(el("div", { class: "empty" }, running
      ? "no demonstrations graded yet — results land per solve pass, so the table fills when the current pass settles. The launch card's console tail carries the live per-task lines."
      : interrupted ? "the run was stopped before the first solve pass settled — resume the run to redo it."
      : "no demonstrations recorded."));
  } else {
    const t = el("table", { class: "kvtable" },
      el("tr", {}, el("th", {}, "task"), el("th", {}, "best"), el("th", {}, "attempts"), el("th", {}, "cost")));
    for (const x of s.tasks) {
      t.append(el("tr", {},
        el("td", {}, x.task),
        el("td", { class: "mono", style: `color:${scoreColor(x.best)}` }, x.best == null ? "—" : f2(x.best)),
        el("td", { class: "mono" }, String(x.attempts ?? "—")),
        el("td", { class: "mono" }, fmtUsd(x.cost))));
    }
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Demonstrations (per train task)"), t));
  }
  nodes.push(el("div", { class: "sub" }, `total mutator spend: ${fmtUsd(s.totalCost)}`));
  ctx.openDrawer(nodes, () => openSolveDrawer(ctx));
}

// Progress of the no-skill baseline's control cells (they ride inside each model's seed train eval —
// design v3 §4). Sized like stages()/testStages(): a model whose seed eval hasn't opened yet contributes
// a full grid of not-started cells, so the bar spans ALL models from the start instead of refilling when
// the next model's eval begins. "Running" keys on the EVAL ROWS (a missing model, or any row still
// 'running'), never on the cells — stray building/pending cell rows in a settled eval are historical
// damage, not live work (same rule as stages()).
function baselineStages(baseline, modelCount = 1) {
  const rollups = Object.values(baseline?.byModel ?? {}).map((m) => m?.rollup).filter(Boolean);
  const perModel = rollups.map((r) => (r.cells ?? []).filter((c) => c.condition === "control"));
  const cells = perModel.flat();
  const grid = Math.max(0, ...perModel.map((cs) => cs.length));
  const slots = Math.max(modelCount, 1);
  const total = Math.max(cells.length, grid * slots);
  const count = (pred) => cells.filter(pred).length;
  const done = count((c) => c.status === "complete" || c.status === "failed");
  const active = count((c) => c.status === "building" || c.status === "grading");
  const graded = count((c) => c.status === "complete");
  const failed = count((c) => c.status === "failed");
  const scored = cells.filter((c) => c.status === "complete" && c.total > 0);
  const evalSoFar = scored.length ? scored.reduce((s, c) => s + c.score_sum / c.total, 0) / scored.length : undefined;
  const running = rollups.length < slots || rollups.some((r) => r.status === "running");
  return { total, done, active, graded, failed, evalSoFar, running };
}

// The standalone no-skill baseline card (design v3 §4 floor): the bare agent with NO skill copied in, on
// the suite, per eval model. It is NOT a round — it sits before round 1 on the timeline; in lineage it
// lives inside the tree as the seed's antecedent. `baseline` is runDetail.baseline
// ({ byModel: { <model>: { eval, cost, steps, n, composite, rollup } }, eval, composite }) or null.
// Same two body states as a round card: the build/grade progress bar while its control cells are still
// measuring, then the eval + comp scores once every model's eval has settled.
export function baselineCard(baseline, { onClick, modelCount = 1 } = {}) {
  const models = baseline?.byModel ? Object.keys(baseline.byModel) : [];
  const st = baselineStages(baseline, modelCount);
  const headline = st.running && st.total
    ? `grading ${st.graded}/${st.total}${st.evalSoFar != null ? ` · eval ${st.evalSoFar.toFixed(2)} so far` : ""}`
    : "bare agent — no skill";
  const card = el("div", { class: "node baseline-node", onclick: onClick, title: "no-skill baseline — the bare agent with no skill copied in, measured on the suite" },
    el("div", { class: "node-head" }, el("span", { class: "node-round" }, "baseline"), el("span", { class: "node-verdict v-baseline" }, "no skill")),
    el("div", { class: "node-headline" }, headline));
  if (st.running) {
    card.append(progressBar(st));
  } else if (models.length === 1) {
    // One model: the exact standalone eval/comp layout the round cards use.
    const b = baseline.byModel[models[0]];
    card.append(el("div", { class: "node-score standalone" },
      el("span", { class: "ns-k" }, "eval"), el("span", { class: "ns-v" }, f4(b.eval)),
      el("span", { class: "ns-k" }, "comp"), el("span", { class: "ns-v" }, f4(b.composite))));
  } else if (models.length) {
    const box = el("div", { class: "baseline-scores" });
    for (const m of models) {
      const b = baseline.byModel[m];
      box.append(el("div", { class: "baseline-row" },
        el("span", { class: "baseline-m" }, shortModel(m)),
        el("span", { class: "ns-k" }, "eval"), el("span", { class: "ns-v" }, f4(b.eval)),
        el("span", { class: "ns-k" }, "comp"), el("span", { class: "ns-v" }, f4(b.composite))));
    }
    card.append(box);
  } else {
    card.append(el("div", { class: "baseline-scores" }, el("div", { class: "dim" }, "—")));
  }
  // Settled with failed control cells: the scores above are means over the completed cells only.
  if (!st.running && st.failed > 0) {
    card.append(el("div", { class: "node-warn", title: "the baseline evaluation settled with failed control cells; scores are means over the completed cells only" },
      `⚠ ${st.failed} cell(s) failed — partial eval`));
  }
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
  // Same metric set and order as the round/test popups (scoreGrid): eval · cost · steps · comp — so the
  // baseline reads on the same footing as every other card. (The control-cell count still shows in the
  // "Cells (task × replicate)" matrix below, so dropping the "cells" column here loses nothing.)
  const grid = el("div", { class: "score-grid bl" },
    el("span", { class: "h" }, ""), el("span", { class: "h" }, "eval"), el("span", { class: "h" }, "cost"),
    el("span", { class: "h" }, "steps"), el("span", { class: "h" }, "comp"));
  for (const m of models) {
    const v = b.byModel[m];
    grid.append(el("span", {}, shortModel(m)),
      el("span", { class: "mono" }, f4(v.eval)), el("span", { class: "mono" }, f4(v.cost)),
      el("span", { class: "mono" }, v.steps != null ? f2(v.steps) : "—"), el("span", { class: "mono" }, f4(v.composite)));
  }
  nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Scores (control cells, per model)"), grid));
  const sec = el("div", { class: "dr-section" }, el("h4", {}, "Cells (task × replicate — control)"));
  for (const m of models) {
    const rollup = b.byModel[m]?.rollup;
    if (models.length > 1) sec.append(el("div", { class: "cells-model-h" }, shortModel(m)));
    const warn = partialWarn(rollup, { condition: "control" });
    if (warn) sec.append(warn);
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
// Mirrors nodeCard's three states: failed → error line; scored → the test's eval/comp (just those two —
// the champion's train scores live in the drawer's test-vs-train grid); measuring → live progress bar.
// Appended left-to-right in click order (seq).
export function testCard(t, { onClick, modelCount = 1, valSuite = null } = {}) {
  const st = testStages(t, modelCount);
  const failed = t.status === "failed";
  const scored = st.complete || (t.status === "complete" && t.test?.composite != null);
  // An on-demand measurement of the run's own VALIDATION suite (e.g. healing a partial val eval)
  // must say so — evaluations are shared, so this entry updates the same eval the rounds gate on.
  const isVal = valSuite != null && t.suite === valSuite;
  const node = el("div", { class: `node test-node ${failed ? "reject" : scored ? "kept" : "running"}`, onclick: onClick },
    el("div", { class: "node-head" },
      el("span", { class: "node-round" }, `test ${t.seq}`),
      el("span", { class: `node-verdict ${failed ? "v-reject" : scored ? "v-kept" : "v-running"}` }, failed ? "failed" : scored ? "done" : "testing")),
    el("div", { class: "node-headline", title: `champion of round ${dispRound(t.round)} on ${t.suite}${isVal ? " — the run's VALIDATION suite; this measurement updates the same evaluation the rounds' val scores read" : ""}${t.replicates != null ? ` at ${t.replicates} replicate${t.replicates === 1 ? "" : "s"} per task` : ""}` },
      `${t.suite}${isVal ? " (validation suite)" : ""} · champion @ round ${dispRound(t.round)}${t.replicates != null ? ` · ${t.replicates}×` : ""}`));
  if (failed) {
    node.append(el("div", { class: "node-error" }, "⚠ test failed — open for details"));
  } else if (scored) {
    const cell = (k, val) => [el("span", { class: "ns-k" }, k), el("span", { class: "ns-v" }, val)];
    node.append(el("div", { class: "node-score standalone" },
      ...cell("eval", f4(t.test.eval)),
      ...cell("comp", f4(t.test.composite))));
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
    el("div", { class: "sub" }, `the champion of round ${dispRound(t.round)} (${(t.hash || "").slice(0, 12)}) measured on ${t.suite}${t.replicates != null ? ` at ${t.replicates} replicate${t.replicates === 1 ? "" : "s"} per task` : ""} — on demand, never part of the optimization${t.suite === run?.val ? ". This is the run's VALIDATION suite: evaluations are shared, so this measurement updates the same evaluation the rounds' val scores read (e.g. re-running a partial eval's failed cells)." : ""}`),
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
      const warn = partialWarn(rollup);
      if (warn) sec.append(warn);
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
// Which curve series the user has toggled OFF via the legend. Kept at module scope so the choice
// survives the dashboard's 1.5s poll, which fully rebuilds the curve each tick — the rebuilt curve
// reads this back to start hidden series hidden and mark their legend buttons "off". Keys are the
// stable series names below ("train" / "val" / "test" / "floor"); only one curve is on screen at a
// time (dashboard-only), so a single shared set is unambiguous.
const hiddenSeries = new Set();

export function curve(attempts, onPick, { suite, valSuite, tests, baseline, onPickTest } = {}) {
  const W = 600, H = 340, padL = 44, padR = 16, padT = 18, padB = 30, COLOR = "#3b82f6", VAL = "#a78bfa", TEST = "#f59e0b", FLOOR = "#94a3b8";
  // One point per round: a population round has multiple scored siblings that would otherwise plot at the
  // same x and zigzag the line — collapse each round to its representative (kept, else best-composite) one.
  // Train evals are deferred to validation-selected candidates, so a rejected round carries ONLY a
  // validation composite — scored on EITHER split keeps it on the x-axis (its val point still plots).
  const scoredByRound = new Map();
  for (const a of attempts) {
    if (a.composite == null && a.val?.composite == null) continue;
    if (!scoredByRound.has(a.round)) scoredByRound.set(a.round, []);
    scoredByRound.get(a.round).push(a);
  }
  const pts = [...scoredByRound.values()].map((sibs) => representative(sibs)).sort((x, y) => x.round - y.round);
  // The VALIDATION composite series (runs gated on a --val suite): the same representative attempts'
  // a.val.composite, so train-vs-validation divergence (overfitting to train) is visible at a glance.
  // Empty on val-less runs / old servers → nothing extra is drawn.
  const valPts = pts.filter((p) => p.val?.composite != null).map((p) => ({ round: p.round, composite: p.val.composite, accepted: p.accepted }));
  // One point per (round, suite, replicates) with a settled composite — two test runs of the same
  // champion+suite+reps share one evaluation, so duplicates collapse; a re-test at a DIFFERENT replicate
  // count is a distinct measurement and keeps its own point.
  const testMap = new Map();
  for (const t of tests ?? []) {
    if (t.round == null || t.test?.composite == null) continue;
    testMap.set(`${t.round}|${t.suite}|${t.replicates ?? ""}`, { round: t.round, suite: t.suite, composite: t.test.composite, seq: t.seq });
  }
  const testPts = [...testMap.values()];
  const floor = baseline?.composite != null && Number.isFinite(baseline.composite) ? baseline.composite : null;
  const card = el("div", { class: "curve-card" });
  if (!pts.length) { card.append(el("div", { class: "empty" }, "no scored rounds yet")); return card; }
  // All series are composite — the legend distinguishes them by name alone. The validation / test /
  // baseline series are only advertised once there's actually something to show.
  const testSuites = [...new Set(testPts.map((p) => p.suite))];
  const rounds = pts.map((p) => p.round);
  const xs = [...rounds, ...testPts.map((p) => p.round)];
  const xmin = Math.min(...xs), xmax = Math.max(...xs, xmin + 1);
  const vals = [...pts.map((p) => p.composite), ...valPts.map((p) => p.composite), ...testPts.map((p) => p.composite), ...(floor != null ? [floor] : [])].filter((v) => v != null);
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
  // One <g> per series, appended in z-order (floor under everything, test on top) so each can be shown
  // or hidden as a unit from the legend. Gridlines/axis/ticks live directly on the svg and are never toggled.
  const gFloor = svg("g", {}), gVal = svg("g", {}), gTrain = svg("g", {}), gTest = svg("g", {});
  s.append(gFloor, gVal, gTrain, gTest);
  // No-skill floor: a flat dotted line across the plot (genome-independent, so no x dependence). Drawn
  // before the round line so the curve reads on top of it.
  if (floor != null) {
    const fl = svg("line", { class: "curve-floor", x1: padL, y1: Y(floor), x2: W - padR, y2: Y(floor), stroke: FLOOR, "stroke-width": 1.5, "stroke-dasharray": "2 5", "stroke-linecap": "round", opacity: 0.9 });
    const title = svg("title"); title.textContent = `no-skill baseline — composite ${f4(floor)} (bare agent, averaged across models)`; fl.append(title);
    gFloor.append(fl);
  }
  // Validation line first (under the train line), so the headline train curve always reads on top.
  if (valPts.length) {
    const vpath = valPts.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p.composite)}`).join(" ");
    gVal.append(svg("path", { d: vpath, fill: "none", stroke: VAL, "stroke-width": 1.8, opacity: 0.85 }));
    for (const p of valPts) {
      const c = svg("circle", { class: "pt pt-val", cx: X(p.round), cy: Y(p.composite), r: 3.2, fill: p.accepted ? VAL : "#0f172a", stroke: VAL, "stroke-width": 1.4 });
      const title = svg("title"); title.textContent = `round ${dispRound(p.round)} — validation composite ${f4(p.composite)} (the KEEP/REJECT gate)`; c.append(title);
      if (onPick) { c.style.cursor = "pointer"; c.addEventListener("click", () => onPick(p.round)); }
      gVal.append(c);
    }
  }
  // Only train-scored rounds join the train line — a val-only (rejected) round would plot at y=null.
  const trainPts = pts.filter((p) => p.composite != null);
  const path = trainPts.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p.composite)}`).join(" ");
  gTrain.append(svg("path", { d: path, fill: "none", stroke: COLOR, "stroke-width": 2, opacity: 0.9 }));
  for (const p of trainPts) {
    const c = svg("circle", { class: "pt", cx: X(p.round), cy: Y(p.composite), r: 3.8, fill: p.accepted ? COLOR : "#0f172a", stroke: COLOR, "stroke-width": 1.5 });
    if (onPick) { c.style.cursor = "pointer"; c.addEventListener("click", () => onPick(p.round)); }
    gTrain.append(c);
  }
  // Test-run composite series: drawn exactly like train/validation — a line joining each suite's
  // measurements (round-sorted) plus a circle marker per point, differing only in colour. testPts are
  // in click order and can span several test suites, so join per suite (points measured on different
  // suites are never connected) after sorting by round. Paths first so the markers read on top.
  for (const st of testSuites) {
    const sp = testPts.filter((p) => p.suite === st).sort((a, b) => a.round - b.round);
    if (sp.length < 2) continue;
    const tpath = sp.map((p, i) => `${i ? "L" : "M"}${X(p.round)},${Y(p.composite)}`).join(" ");
    gTest.append(svg("path", { d: tpath, fill: "none", stroke: TEST, "stroke-width": 1.8, opacity: 0.85 }));
  }
  for (const p of testPts) {
    const c = svg("circle", { class: "pt pt-test", cx: X(p.round), cy: Y(p.composite), r: 3.2, fill: TEST, stroke: TEST, "stroke-width": 1.4 });
    const title = svg("title"); title.textContent = `round ${dispRound(p.round)} — ${p.suite || "test"} composite ${f4(p.composite)}`; c.append(title);
    // a test point is a test-run measurement, not a mutation round — open the test drawer, not the round popup
    const pick = onPickTest && p.seq != null ? () => onPickTest(p.seq) : onPick && (() => onPick(p.round));
    if (pick) { c.style.cursor = "pointer"; c.addEventListener("click", pick); }
    gTest.append(c);
  }
  // Legend items are toggle buttons: clicking one shows/hides its whole series and remembers the choice
  // in `hiddenSeries` so it sticks across live-poll rebuilds. Built after the groups so it can bind to them.
  const legendItem = (key, swatch, label, group) => {
    if (hiddenSeries.has(key)) group.style.display = "none";
    const btn = el("button", { class: `legend-item${hiddenSeries.has(key) ? " off" : ""}`, type: "button", title: "show / hide this series" }, swatch, el("span", {}, label));
    btn.addEventListener("click", () => {
      const nowHidden = !hiddenSeries.has(key);
      if (nowHidden) hiddenSeries.add(key); else hiddenSeries.delete(key);
      group.style.display = nowHidden ? "none" : "";
      btn.classList.toggle("off", nowHidden);
    });
    return btn;
  };
  const legend = el("div", { class: "curve-legend" },
    legendItem("train", lineSwatch(COLOR), suite || "train", gTrain),
    valPts.length ? legendItem("val", lineSwatch(VAL), `${valSuite || "validation"} (gate)`, gVal) : null,
    testPts.length ? legendItem("test", lineSwatch(TEST), `test (${testSuites.join(", ")})`, gTest) : null,
    floor != null ? legendItem("floor", dashSwatch(FLOOR), "no skill", gFloor) : null);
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

// cost & steps are "lower is better", so a DECREASE (negative Δ) is the improvement and must read green.
// eval & composite are "higher is better" and keep the natural sign. Returns the delta colour class,
// blank for a null/zero Δ. Used by both score grids so the two views stay consistent.
const LOWER_BETTER = new Set(["cost", "steps"]);
function deltaCls(k, d) {
  if (d == null || d === 0) return "";
  const improved = LOWER_BETTER.has(k) ? d < 0 : d > 0;
  return improved ? "delta-pos" : "delta-neg";
}

// The score & verdict table for a round (vs the incumbent it was compared against).
export function scoreGrid(a) {
  const grid = el("div", { class: "score-grid" },
    el("span", { class: "h" }, ""), el("span", { class: "h" }, "value"), el("span", { class: "h" }, "Δ vs incumbent"));
  for (const k of ["eval", "cost", "steps", "composite"]) {
    grid.append(el("span", {}, k), el("span", { class: "mono" }, f4(a[k])),
      el("span", { class: `mono ${deltaCls(k, a["d_" + k])}` }, a.round === 0 ? "—" : sd(a["d_" + k])));
  }
  return grid;
}

// The two-suite score & verdict table: train AND validation values side by side, each with its Δ vs the
// incumbent this candidate was compared against (train Δ from the attempt row; validation Δ re-derived
// server-side vs the parent's validation eval — the gate's own comparison). Only rendered when the
// attempt carries a validation block (a.val, runs launched with --val); callers fall back to scoreGrid.
export function scoreGridBoth(a) {
  const grid = el("div", { class: "score-grid both" },
    el("span", { class: "h" }, ""),
    el("span", { class: "h" }, "train"), el("span", { class: "h" }, "Δ"),
    el("span", { class: "h", title: a.val?.suiteId ? `validation suite ${a.val.suiteId} — the KEEP/REJECT gate` : "the KEEP/REJECT gate" }, "validation"), el("span", { class: "h" }, "Δ"));
  const dcell = (k, d) => el("span", { class: `mono ${deltaCls(k, d)}` }, a.round === 0 ? "—" : sd(d));
  for (const k of ["eval", "cost", "steps", "composite"]) {
    grid.append(el("span", {}, k),
      el("span", { class: "mono" }, f4(a[k])), dcell(k, a["d_" + k]),
      el("span", { class: "mono" }, f4(a.val?.[k])), dcell(k, a.val?.["d_" + k]));
  }
  return grid;
}

// The score & verdict grid across ONE OR MORE suites (train / validation / test), each column a value +
// Δ pair. `columns` = [{ label, title?, data, round }] where `data` carries eval/cost/steps/composite and
// d_eval/d_cost/d_steps/d_composite. Generalizes scoreGrid (1 col) / scoreGridBoth (2 cols) to N columns
// so the test suite reads exactly like the others. grid-template-columns is set inline for the column
// count; the round-0 dash (seed has no prior reference) applies per column.
export function scoreGridSplits(columns) {
  const grid = el("div", { class: "score-grid multi", style: `grid-template-columns: auto repeat(${columns.length * 2}, minmax(0, 1fr))` },
    el("span", { class: "h" }, ""));
  for (const c of columns) grid.append(el("span", { class: "h", title: c.title || "" }, c.label), el("span", { class: "h", title: c.title || "" }, "Δ"));
  for (const k of ["eval", "cost", "steps", "composite"]) {
    grid.append(el("span", {}, k));
    for (const c of columns) grid.append(
      el("span", { class: "mono" }, f4(c.data?.[k])),
      el("span", { class: `mono ${deltaCls(k, c.data?.["d_" + k])}` }, c.round === 0 ? "—" : sd(c.data?.["d_" + k])));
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
  // Natural (numeric-aware) order so task2 sorts before task10 and bare numeric ids read 1,2,…,10 — a
  // plain .sort() is lexicographic and interleaves them (1, 10, 11, 2, …).
  const tasks = [...new Set(cells.map((c) => c.task))].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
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

// ── live transcript <pre> that survives drawer rebuilds ───────────────────────
// The live poll rebuilds the whole drawer body every ~1.5s (app.js calls the drawer's reopen hook). A
// naive `pre` re-created as "loading…" and async-filled makes the transcript vanish and reappear each
// tick, and — because the body's height collapses while "loading…" is up — the drawer's scroll restore
// clamps to the top. Fix (the same keep-the-DOM-honest rule as the timeline's reconcileCards): the last
// fetched text is cached per key, so a rebuilt element starts out with the previous content (no flash,
// full height for the scroll restore), and the outgoing element's own scroll position is carried onto
// its replacement — pinned at the tail keeps following the tail (follow: true), anywhere else stays put.
// Carrying the position is not enough while the user is actively scrolling — swapping the node cancels
// the gesture (wheel momentum, scrollbar drag) — so openNodeDrawer skips the rebuild entirely when the
// transcript is the only live content and nothing else changed (see its data-logsig gate), calling
// logSetText on the existing element instead.
const _logCache = new Map(); // key -> last fetched text (bounded; only a handful of rounds are ever live)
const atLogTail = (p) => p.scrollHeight - p.scrollTop - p.clientHeight < 24;
function logSetText(pre, text, follow) {
  const key = pre.dataset.logkey;
  if (_logCache.size > 8 && !_logCache.has(key)) _logCache.delete(_logCache.keys().next().value);
  _logCache.set(key, text);
  if (pre.textContent === text) return; // unchanged — leave the DOM (and its scroll) alone
  const pinned = atLogTail(pre), top = pre.scrollTop;
  pre.textContent = text;
  pre.scrollTop = follow && pinned ? pre.scrollHeight : top;
}
function logPre(key, { placeholder, follow = false } = {}) {
  const prev = document.querySelector(`#drawer-body pre.log[data-logkey="${key}"]`);
  const carried = prev ? { top: prev.scrollTop, pinned: atLogTail(prev) } : { top: 0, pinned: follow };
  const pre = el("pre", { class: "log", "data-logkey": key }, _logCache.get(key) ?? placeholder);
  // The new element gets its layout when the drawer body is swapped (later in this same tick) — apply
  // the carried-over scroll right after that, once it can actually scroll.
  queueMicrotask(() => { pre.scrollTop = follow && carried.pinned ? pre.scrollHeight : carried.top; });
  return { pre, setText: (text) => logSetText(pre, text, follow), hasCache: _logCache.has(key) };
}

// ── the round popup, shared by Home and Lineage (identical content) ───────────
// Action buttons grouped at the top-right; then title + verdict, the mutation, the score & verdict,
// and the cell matrix (click a cell → its drill-down, with a back button to this popup).
export function openNodeDrawer(ctx, round, seq = null) {
  const sibs = (ctx.store.run?.attempts ?? []).filter((x) => x.round === round);
  if (!sibs.length) return;
  // A round may hold several siblings (branching/population). Open the requested sequence, else the round's
  // representative (kept, else best-composite) — so opening a round lands on its champion, not sibling 0.
  const a = (seq != null && sibs.find((x) => (x.sequence ?? 0) === seq)) || representative(sibs);
  const aseq = a.sequence ?? 0;
  const v = verdict(a);
  const isFail = (a.note || "").startsWith("mutate failed") || (a.note || "").startsWith("broken reference");
  const isMutating = !a.candidate_hash && a.note === "mutating";
  // Transcript views (mid-mutate, failed round): rebuilding the drawer swaps the <pre>, and even with
  // its scroll position carried over the swap cancels an in-progress scroll gesture (wheel momentum,
  // scrollbar drag) — every poll tick, while the user is trying to read. When the drawer already shows
  // this exact transcript and nothing else it renders has changed, refresh the text in place and leave
  // the DOM alone; any real change (verdict flip, new sibling, scores landing) misses the signature
  // and falls through to the full rebuild.
  const logKey = `${ctx.store.runId}|${a.round}|${aseq}`;
  const logSig = (isMutating || isFail)
    ? JSON.stringify(sibs.map((s) => [s.sequence ?? 0, s.note, s.candidate_hash, s.accepted, s.composite, s.val?.eval]))
    : null;
  if (logSig != null) {
    const live = document.querySelector(`#drawer.open pre.log[data-logkey="${logKey}"]`);
    if (live && live.dataset.logsig === logSig) {
      api(`/api/mutate-log/${a.round}?seq=${aseq}`)
        .then((d) => { if (d?.text) logSetText(live, d.text, isMutating); })
        .catch(() => {}); // transient fetch error: keep the last text
      return;
    }
  }
  const actions = el("div", { class: "dr-actions-top" },
    a.candidate_hash ? el("button", { class: "btn-ghost sm", onclick: () => { ctx.go("run", { run: ctx.store.runId, round: a.round, seq: aseq }); ctx.closeDrawer(); } }, "Detailed analysis →") : null,
    a.candidate_hash ? el("button", { class: "btn-ghost sm", onclick: () => { ctx.go("lineage", { run: ctx.store.runId, focus: a.candidate_hash }); ctx.closeDrawer(); } }, "Lineage") : null);
  // Sibling switcher: one chip per candidate this round, so you can flip c0 ↔ c1 in place. Multi only.
  const switcher = sibs.length > 1
    ? el("div", { class: "dr-siblings" }, ...sibs.map((s) => {
        const sq = s.sequence ?? 0, sv = verdict(s);
        return el("button", { class: `dr-sib ${sv.vcls}${sq === aseq ? " on" : ""}`, onclick: () => openNodeDrawer(ctx, round, sq) },
          `c${sq}`, el("span", { class: "dr-sib-label" }, sv.label));
      }))
    : null;
  const nodes = [
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, a.round === 0 ? "Round 1 (seed)" : `Round ${dispRound(a.round)}${sibs.length > 1 ? ` · c${aseq}` : ""}`),
        el("span", { class: `badge ${v.vcls}` }, v.label),
        a.candidate_hash ? null : el("span", { class: "dr-hash" }, "(no genome)")),
      actions),
  ];
  if (switcher) nodes.push(switcher);
  // Mid-mutate: the agent is editing the skill right now — show the streaming transcript instead of
  // a summary (there is none yet). mutate.log is written live and the poll's reopen refreshes this
  // drawer in place; logPre keeps the refresh flash-free and scroll-stable (see its comment).
  if (isMutating) {
    const { pre, setText, hasCache } = logPre(logKey, { placeholder: "loading live transcript…", follow: true });
    pre.dataset.logsig = logSig;
    nodes.push(el("div", { class: "dr-section" },
      el("h4", {}, "Mutation in progress"),
      el("div", { class: "sub" }, "the mutator agent is editing the skill — the transcript below streams live and follows the tail (scroll up to hold your place)"),
      pre));
    api(`/api/mutate-log/${a.round}?seq=${aseq}`)
      .then((d) => setText(d?.text || "(transcript not started yet)"))
      .catch(() => { if (!hasCache) setText("(transcript not started yet)"); }); // transient fetch error: keep the last text
  }
  // A successful (or seed) round: show the change summary/reasoning. A non-failure note (rare) rides along.
  if (a.summary || a.reasoning || (a.note && !isFail && !isMutating)) {
    nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Mutation"),
      el("div", { class: "reason" },
        a.summary ? el("div", { class: "summary" }, a.summary) : null,
        a.reasoning ? el("div", {}, a.reasoning) : null,
        (a.note && !isFail) ? el("div", { style: "color:#fcd34d;margin-top:.4rem" }, failNote(a.note, a.note)) : null)));
  }
  // A failed round: the reason (cleaned of the "mutate failed:" prefix + the on-disk pointer) followed by
  // the actual transcript, loaded straight from disk into the drawer — no "see the log file" dead-end.
  // Same logPre treatment (same key, so a mutate→fail transition carries the text over seamlessly): a
  // failed round's drawer is still rebuilt by the live poll while the RUN keeps running.
  if (isFail) {
    const { pre, setText, hasCache } = logPre(logKey, { placeholder: "loading transcript…" });
    pre.dataset.logsig = logSig;
    nodes.push(el("div", { class: "dr-section" },
      el("h4", {}, "Failure"),
      el("div", { class: "reason", style: "color:#fcd34d;margin-bottom:.6rem" }, failNote(a.note, "mutation failed")),
      el("h4", {}, "Transcript"),
      pre));
    api(`/api/mutate-log/${a.round}?seq=${aseq}`)
      .then((d) => setText(d?.text || "(no transcript on disk for this round)"))
      .catch(() => { if (!hasCache) setText("(no transcript on disk for this round)"); });
  }
  // Score & verdict: train + validation side by side when the run gates on a validation suite (a.val),
  // else the classic single-suite grid — both compare against the incumbent this candidate was gated on.
  // A candidate rejected on the validation gate has only a validation score (its train eval is deferred),
  // so gate on either score, not just the train composite — otherwise the reject shows no scores at all.
  if (a.composite != null || (a.val && a.val.eval != null)) nodes.push(el("div", { class: "dr-section" }, el("h4", {}, "Score & verdict"),
    a.val && a.val.eval != null ? scoreGridBoth(a) : scoreGrid(a)));
  // Per-model cell grids: one labelled matrix per model the RUN evaluates — not just the ones with a rollup
  // so far. Multi-model runs evaluate models one after another, so mid-run a model can still be pending; we
  // render every run model (with a placeholder for any not evaluated yet) so the count always matches the run.
  // With a validation suite the round evaluated TWO suites, so two labelled sections render (train, then
  // validation). Test-suite measurements still live on the test timeline (testCard/openTestDrawer) only.
  const run = ctx.store.run?.run;
  const runModels = run?.models ? run.models.split(",") : (run?.model ? [run.model] : []);
  const models = runModels.length ? runModels
    : [...new Set([...(a.evaluations || []).map((e) => e.model), ...(a.evaluation ? [a.evaluation.model] : [])])];
  if (a.candidate_hash && models.length) {
    const cellSection = (title, evalsList) => {
      const sec = el("div", { class: "dr-section" }, el("h4", {}, title));
      const byModel = new Map((evalsList || []).map((e) => [e.model, e.rollup]));
      for (const model of models) {
        const rollup = byModel.get(model);
        if (models.length > 1) sec.append(el("div", { class: "cells-model-h" }, shortModel(model)));
        const warn = partialWarn(rollup);
        if (warn) sec.append(warn);
        sec.append(rollup
          ? cellGrid(rollup, (evalId, c) => openCellDrawer(ctx, evalId, c, round))
          : el("div", { class: "empty" }, "not evaluated for this model yet."));
      }
      return sec;
    };
    const trainEvals = a.evaluations?.length ? a.evaluations : (a.evaluation ? [{ model: a.evaluation.model, rollup: a.evaluation }] : []);
    nodes.push(cellSection(a.val ? `Cells (task × replicate) — train · ${run?.suite ?? "train"}` : "Cells (task × replicate)", trainEvals));
    if (a.val) nodes.push(cellSection(`Cells (task × replicate) — validation · ${a.val.suiteId ?? "validation"}`, a.val.evaluations));
  }
  ctx.openDrawer(nodes, () => openNodeDrawer(ctx, round, seq));
}

export async function openCellDrawer(ctx, evalId, c, round, onBack) {
  // remember the parent drawer's scroll so ← back lands where the user clicked the cell
  const prevScroll = document.querySelector("#drawer-body")?.scrollTop ?? 0;
  // clear the drawer's reopen hook synchronously (before the fetch) so a live poll can't revert this
  ctx.openDrawer([el("div", { class: "empty" }, "loading cell…")], null);
  const goBack = onBack ?? (round != null ? () => openNodeDrawer(ctx, round) : () => ctx.closeDrawer());
  const back = async () => {
    await goBack();
    const b = document.querySelector("#drawer-body");
    if (b) b.scrollTop = prevScroll;
  };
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
    el("div", { class: "fb-head" }, el("span", { class: "lf-label" }, "score formula",
      helpIcon("Each row is coefficient × metric. '/ seed' normalizes the metric to the seed skill's value; 'raw' uses it as-is. The preview shows exactly the prose the mutator agent reads."))),
    list, addRow, preview, status);

  return {
    root,
    getFormula() { return { terms: terms.map((t) => ({ metric: t.metric, coefficient: Number(t.coefficient), normalize: t.normalize })) }; },
    isValid() { return terms.length > 0 && terms.some((t) => Number(t.coefficient) !== 0) && terms.every((t) => METRICS.includes(t.metric) && Number.isFinite(Number(t.coefficient))); },
  };
}

// ── v4 strategy sub-form ─────────────────────────────────────────────────────
// The launcher's per-strategy tuning block. Choosing a strategy in the picker swaps in the
// matching field set (branching → width, population → pool/children/rate); greedy has no options
// and hides the block. .getOpts() returns the current values as a JSON-ready object; the launcher
// folds it into --strategy-opts.

export function strategyOptions() {
  const fields = {};
  function num(id, val, min, max, step = "1") {
    const inp = el("input", { type: "number", value: String(val), min: String(min), max: String(max ?? ""), step });
    fields[id] = inp;
    return inp;
  }
  const hlabel = (text, help) => el("span", { class: "lf-label" }, text, help ? helpIcon(help) : null);
  const branchingRow = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, hlabel("width (K attempts / round)", "K independent attempts at one round objective — K mutate + K evaluate calls per round."), num("width", 3, 1, 12)),
    el("div", {}));
  const popRow = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, hlabel("pool (N)", "How many genomes are kept in the population each generation."), num("pool", 4, 1, 20)),
    el("label", { class: "lf-field" }, hlabel("children (M)", "Children produced each generation — M mutate + M evaluate calls per generation."), num("children", 2, 1, 8)));
  const popRow2 = el("div", { class: "lf-row2" },
    el("label", { class: "lf-field" }, hlabel("crossover rate (0–1)", "Probability a child is produced by crossover (merging two parents) rather than mutation."),
      (() => { const inp = el("input", { type: "number", value: "0.5", min: "0", max: "1", step: "0.05" }); fields.crossoverRate = inp; return inp; })()),
    el("div", {}));

  const wraps = {
    greedy: el("div", {}),
    branching: el("div", { class: "lf-reveal" }, branchingRow),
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
      if (current === "population") return {
        pool: numv("pool") ?? 4,
        children: numv("children") ?? 2,
        crossoverRate: numv("crossoverRate") ?? 0.5,
      };
      return {};
    },
  };
}
