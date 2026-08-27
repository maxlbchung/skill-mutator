// Dashboard — watch ONE run live: the title/round-controller card, the optimization curve, and the
// per-round timeline (with the standalone baseline card before round 1). Only the banner / launches /
// timeline / curve regions repaint on the 1.5s poll. The "New run" launcher lives in lib/launcher.js.

import { $, el, api, f4, apiPost, fmtWhen, shortModel, dispRound, switchToggle, helpIcon } from "../lib/util.js";
import { nodeCard, clusterCard, baselineCard, solveCard, testCard, curve, openNodeDrawer, openBaselineDrawer, openSolveDrawer, openTestDrawer, runNameEditor } from "../lib/components.js";
import { groupRounds } from "../lib/siblings.js";
import { openLaunchDrawer } from "../lib/launcher.js";

let selectedRound = null, selectedSeq = null;
let dragging = false, justDragged = false; // drag-to-scroll state for the timeline strip

export async function render(root, ctx) {
  if (!root.querySelector(".home-page")) buildSkeleton(root, ctx);
  updateBanner(ctx);
  updateRoundBar(ctx);
  updateTestControls(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
  updateTestTimeline(ctx);
}

// Live tick (poll): refresh the dynamic regions IN PLACE without a full re-render, preserving the page
// scroll and the timeline's horizontal scroll so a live run doesn't yank the view every 1.5s.
export function tick(ctx) {
  if (!document.querySelector(".home-page")) return; // not built yet (route hasn't rendered)
  const y = window.scrollY, x = window.scrollX;
  updateBanner(ctx);
  updateRoundBar(ctx);
  updateTestControls(ctx);
  updateLaunches(ctx);
  updateTimeline(ctx);
  updateTestTimeline(ctx);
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
    el("div", { class: "section-head" }, "Mutation timeline"),
    el("div", { id: "home-timeline" }),
    // The TEST timeline: on-demand "Run test" measurements of the then-champion, appended per click —
    // its own strip so test spend never reads as part of the mutation trajectory. Tests start from the
    // title card's "▶ Run test" button (openTestLaunchDrawer); the live bar rides in the title card.
    el("div", { class: "section-head" }, "Test timeline"),
    el("div", { id: "test-timeline" }),
    // The live launch console (run.mjs stdout tail + failed-launch surfacing) sits at the BOTTOM of the
    // page (user preference): the cards above carry the structured progress; this is the raw feed.
    el("div", { id: "home-launches" })));
}

// The run/title card (left of the top row): a header with the skill name, a status pill and the two launch
// actions (Run test / New run), then a tidy two-column meta grid. Built ONCE; the buttons read ctx at click
// time, so the live poll only repaints the dynamic parts (#tc-title / #tc-status / #tc-meta) via updateBanner
// (the Run-test button's enabled state is kept fresh by updateTestControls).
function titleCard(ctx) {
  return el("div", { class: "title-card" },
    el("div", { class: "tc-head" },
      el("div", { class: "tc-id" },
        el("div", { class: "tc-titlerow" },
          el("h2", { id: "tc-title", class: "tc-title" }, "—"),
          // The rename ✎ sits next to the title — the name is shown there, so no separate meta row.
          el("span", { id: "tc-nameedit" })),
        el("span", { id: "tc-status", class: "tc-status" })),
      el("div", { class: "tc-actions" },
        el("button", { class: "btn-ghost", onclick: () => openDetailsDrawer(ctx) }, "⚙ all settings"),
        el("button", { id: "tc-testbtn", class: "btn-ghost", onclick: () => openTestLaunchDrawer(ctx) }, "▶ Run test"),
        el("button", { class: "btn-primary", onclick: () => openLaunchDrawer(ctx) }, "▶ New run"))),
    el("div", { id: "tc-meta", class: "tc-meta" }),
    // The round controller (live bar + ± / stop·resume) — repainted in place by updateRoundBar.
    el("div", { id: "tc-rounds" }),
    // The LIVE test bar (only while a test is measuring) — updateTestControls.
    el("div", { id: "tc-test" }));
}

// ── test controller ────────────────────────────────────────────────────────────
// Whether a test can start right now, shared by the head button and the launch drawer. Mirrors the
// server-side guard: testing never runs in parallel with mutating or another launch. Also resolves the
// LIVE test (if any): a 'running' row that plausibly still IS running — a server launch is alive, or the
// row is fresh (covers CLI-run tests, which the server's launch list can't see). A row orphaned by a
// killed process stops blocking the controls after the freshness window.
function testGate(ctx) {
  const detail = ctx.store.run;
  const run = detail?.run;
  if (!run) return { run: null, active: null, session: null, disabled: true, why: "no run selected" };
  const tests = detail?.testRuns ?? [];
  const options = detail?.testSuites?.options ?? [];
  const launchBusy = (ctx.store.launches || []).some((l) => l.status === "running");
  const FRESH_MS = 30 * 60 * 1000;
  const active = tests.find((t) => t.status === "running" && (launchBusy || Date.now() - Date.parse(t.created_at) < FRESH_MS));
  // The live session's plan, feeding the test bar: distinct champions already COMPLETE on the active
  // session's suite + replicate count (the runner's own done-set rule), the session cap
  // (runs.tests_target — adjustable via the bar's ± / stop), and the lineage length (the cap's max).
  let session = null;
  if (active) {
    const completed = new Set(tests
      .filter((t) => t.suite === active.suite && t.replicates === active.replicates && t.status === "complete" && t.hash)
      .map((t) => t.hash)).size;
    session = {
      completed,
      target: Math.max(run.tests_target ?? completed + 1, completed + 1),
      lineage: detail?.testSuites?.lineage ?? null,
    };
  }

  const mutating = run.status === "running";
  const noChampion = !run.champion;
  const disabled = !!active || mutating || launchBusy || noChampion || !options.length;
  const why = active ? "a test is already measuring"
    : mutating ? "the run is still mutating — testing and mutating never run in parallel"
    : launchBusy ? "another run is in progress"
    : noChampion ? "no champion yet — nothing to test"
    : !options.length ? "this skill ships no test-split suites to test on"
    : "evaluate the champion lineage on a test suite (opens a popup — spends tokens)";
  return { run, active, session, disabled, why };
}

// Keep the head's "▶ Run test" button enabled/disabled (tooltip = why), and render the LIVE test bar in
// #tc-test while a test is measuring — the SAME bar as the round controller (rc-*: striped running fill,
// centered "X/Y completed" label, − / ■ / + controls), counting lineage POINTS instead of rounds. The
// per-point cell progress lives on the test timeline's card below. Signature-gated like the round bar so
// an idle tick never touches the DOM (and never yanks a button mid-click). The idle controls (suite /
// tests / replicates / concurrency) live in the popup — openTestLaunchDrawer.
function updateTestControls(ctx) {
  const host = $("#tc-test");
  if (!host) return;
  const g = testGate(ctx);
  const btn = $("#tc-testbtn");
  if (btn) { btn.disabled = g.disabled; btn.title = g.why; }
  if (!g.run) { host.innerHTML = ""; host.dataset.sig = ""; return; }

  const sig = [g.run.id, g.active ? `${g.active.seq}|${g.session.completed}|${g.session.target}|${g.session.lineage}` : ""].join("|");
  if (host.dataset.sig === sig) return;
  host.dataset.sig = sig;
  host.innerHTML = "";
  if (g.active) host.append(testBar(ctx, g));
}

// The live TEST bar — the round bar's look, animation and controls (rc-*), on lineage points: the fill
// spans the completed points plus the one being measured (the animated stripes say "in progress"), the
// LABEL counts only COMPLETED points, and − / ■ / + adjust the session cap (runs.tests_target). The test
// runner re-reads the cap between points, so every move lands at a point boundary — the in-flight point
// always finishes (which is why − and ■ floor at completed + 1).
function testBar(ctx, g) {
  const { completed, target, lineage } = g.session;
  const total = Math.max(target, 1);
  const filled = Math.min(completed + 1, total); // the in-flight point rides the fill, not the label
  const pct = Math.max(0, Math.min(100, (filled / total) * 100));
  const fill = el("div", { class: "rc-fill running", style: `width:${pct.toFixed(1)}%` });
  const line = el("div", { class: "rc-line", style: `left:${pct.toFixed(1)}%` });
  const text = el("div", { class: "rc-label" }, `${completed}/${total} tests completed · test ${g.active.seq} (round ${dispRound(g.active.round)}) running`);
  const bar = el("div", { class: "rc-bar", title: `${completed} of ${total} test points completed · measuring the round-${dispRound(g.active.round)} champion on ${g.active.suite}` }, fill, line, text);

  const status = el("div", { class: "rc-status" });
  async function act(action) {
    status.textContent = "working…"; status.className = "rc-status";
    try {
      const res = await apiPost("/api/control", { runId: g.run.id, action });
      if (!res.ok) { status.textContent = "✗ " + res.error; status.className = "rc-status err"; return; }
      await ctx.reload(); // repaints the bar from fresh state (drops this status line)
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "rc-status err"; }
  }
  const atFloor = target <= completed + 1;
  const atCap = lineage != null && target >= lineage;
  const minus = el("button", {
    class: "rc-btn", disabled: atFloor ? "" : null,
    title: atFloor ? "cannot lower below the points already measured or in flight" : "remove a test point — lower the cap",
    onclick: () => act("test-remove"),
  }, "–");
  const stop = el("button", { class: "rc-btn stop", title: "stop after the current test point", onclick: () => act("test-stop") }, "■");
  const plus = el("button", {
    class: "rc-btn", disabled: atCap ? "" : null,
    title: atCap ? "the whole champion lineage is already covered" : "add a test point — raise the cap",
    onclick: () => act("test-add"),
  }, "+");

  return el("div", { class: "rc" },
    el("div", { class: "rc-row" },
      el("div", { class: "rc-barwrap" }, bar),
      el("div", { class: "rc-btns" }, minus, stop, plus)),
    status);
}

// ── the "Run test" popup (title card → ▶ Run test) ─────────────────────────────
// Configure and start an on-demand test of the CHAMPION LINEAGE (every round's champion from the seed
// to the current one; lineage points already measured on the suite at this replicate count are skipped,
// so re-testing after more rounds only computes the new champions): suite (ONLY this skill's TEST-split
// suites — the server restricts the options; the runner refuses anything else), how many tests to run
// (new lineage points this session, capped at the lineage length — rides as --tests and seeds the live
// bar's cap), per-test replicates, and concurrency (how many task cells run at the same time — rides as
// --concurrency). Replicates default to what the last test used (else the run's own count) so a
// deliberate "cheap sanity test at 2, final at 10" choice sticks; tests default to everything remaining
// on the picked suite at the picked replicate count (recomputed when either changes); concurrency
// defaults to what the mutation run used. State is read fresh at open time.
function openTestLaunchDrawer(ctx) {
  const detail = ctx.store.run;
  const run = detail?.run;
  if (!run) return;
  const g = testGate(ctx);
  const tests = detail?.testRuns ?? [];
  const options = detail?.testSuites?.options ?? [];
  const preferred = detail?.testSuites?.preferred;
  const lineage = detail?.testSuites?.lineage ?? null;
  let spec = {};
  try { spec = JSON.parse(run.launch_json ?? "{}") || {}; } catch {}

  // Same labelled-control + "?" tooltip pattern as the New-run drawer (see launcher.js): descriptions
  // live in the hover tooltip, not inline.
  const field = (label, control, help) => el("label", { class: "lf-field" },
    el("span", { class: "lf-label" }, label, help ? helpIcon(help) : null), control);
  const sel = el("select", { ...(options.length ? {} : { disabled: "" }) },
    ...(options.length
      ? options.map((o) => el("option", { value: o.value, ...(o.value === preferred ? { selected: "" } : {}) }, o.label))
      : [el("option", { value: "" }, "(no test suites)")]));
  const reps = el("input", { type: "number", min: "1", max: "20", value: String(tests[tests.length - 1]?.replicates ?? run.replicates ?? 5) });
  // "tests to run": how many NEW lineage points this session measures (seed-first), capped at the
  // champion lineage length. Defaults to everything REMAINING on the picked suite at the picked
  // replicate count (already-measured points are skipped by the runner and don't count here), so it
  // recomputes when either picker changes. The live bar's ± / stop can still adjust it mid-session.
  const testsIn = el("input", { type: "number", min: "1", max: lineage != null ? String(lineage) : "999" });
  const remaining = () => {
    if (lineage == null) return null;
    const suiteId = options.find((o) => o.value === sel.value)?.id ?? sel.value;
    const r = Math.floor(Number(reps.value));
    const done = new Set(tests
      .filter((t) => t.suite === suiteId && t.replicates === r && t.status === "complete" && t.hash)
      .map((t) => t.hash)).size;
    return Math.max(1, lineage - done);
  };
  const syncTests = () => { const r = remaining(); if (r != null) testsIn.value = String(r); };
  sel.addEventListener("change", syncTests);
  reps.addEventListener("input", syncTests);
  syncTests();
  const conc = el("input", { type: "number", min: "1", max: "32", value: String(run.concurrency_override ?? spec.concurrency ?? ctx.store.cfg?.concurrency ?? 6) });
  const status = el("div", { class: "lf-status" });
  const start = el("button", { class: "btn-primary", ...(g.disabled ? { disabled: "" } : {}), title: g.why, onclick: async () => {
    const n = Math.floor(Number(reps.value));
    if (!(n >= 1)) { status.textContent = "✗ replicates must be ≥ 1"; status.className = "lf-status err"; return; }
    const k = Math.floor(Number(testsIn.value));
    if (!(k >= 1)) { status.textContent = "✗ tests to run must be ≥ 1"; status.className = "lf-status err"; return; }
    const c = Math.floor(Number(conc.value));
    if (!(c >= 1)) { status.textContent = "✗ parallel cells must be ≥ 1"; status.className = "lf-status err"; return; }
    status.textContent = "starting…"; status.className = "lf-status";
    try {
      const res = await apiPost("/api/launch", { testRun: run.id, suite: sel.value, tests: k, replicates: n, concurrency: c });
      if (!res.ok) { status.textContent = "✗ " + res.error; status.className = "lf-status err"; return; }
      ctx.closeDrawer();
      ctx.reload(); // the live test bar takes over in the title card
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "lf-status err"; }
  } }, "▶ Run test");

  ctx.openDrawer([
    el("h3", {}, "Run test"),
    el("div", { class: "sub" }, "Measure the champion lineage — every round's champion from the seed to the current one — on a test suite, giving the full test curve. Points already measured at this replicate count are skipped, so re-testing after more rounds only computes the new champions. On-demand and report-only — results land on the test timeline and never steer the search. This spends tokens (one evaluation per new lineage point)."),
    el("div", { class: "lf-drawer" },
      field("test suite", sel, "Which suite to evaluate the champion lineage on. Only this skill's test-split suites are offered — the loop already owns the train and validation suites."),
      el("div", { class: "lf-row2" },
        field("tests to run", testsIn, `How many new lineage points (champion tests) to measure this session, seed-first — capped at the champion lineage (${lineage ?? "?"} point${lineage === 1 ? "" : "s"}). Points already measured on this suite at this replicate count are skipped and don't count. Adjustable live from the bar in the title card (− / ■ / +).`),
        field("replicates / task", reps, `How many times each task is repeated (a cheap sanity test might use 2, a final one 10). The mutation run used ${run.replicates ?? "?"}.`)),
      el("div", { class: "lf-row2" },
        field("parallel cells (concurrency)", conc, `How many task cells run at the same time. The mutation run used ${run.concurrency_override ?? spec.concurrency ?? ctx.store.cfg?.concurrency ?? "?"}.`)),
      g.disabled ? el("div", { class: "lf-status err" }, "✗ " + g.why) : null,
      start, status),
  ], null);
}

// ── the "all settings" popup (title card → ⚙ all settings) ──────────────────────
// Every setting the run was launched with, read from the run row + its launch spec (launch_json —
// absent on legacy runs, whose fields show "—"). Display-only EXCEPT the two live-adjustable knobs
// (round cap, concurrency), which post a control action — see editNumber below.
function openDetailsDrawer(ctx) {
  const run = ctx.store.run?.run;
  if (!run) return;
  let spec = {};
  try { spec = JSON.parse(run.launch_json ?? "{}") || {}; } catch {}
  let sopts = {};
  try { sopts = JSON.parse(run.strategy_opts ?? "{}") || {}; } catch {}
  let formula = null;
  try { formula = run.formula_json ? JSON.parse(run.formula_json) : null; } catch {}
  let weights = {};
  try { weights = JSON.parse(run.weights_json ?? "{}") || {}; } catch {}
  const models = run.models ? run.models.split(",") : (run.model ? [run.model] : []);
  const hasSpec = !!run.launch_json;

  const kv = (k, v, mono = false) => [
    el("div", { class: "rd-k" }, k),
    el("div", { class: mono ? "rd-v mono" : "rd-v" }, v == null || v === "" ? "—" : v),
  ];
  const section = (title, ...pairs) => el("div", { class: "dr-section" },
    el("h4", {}, title), el("div", { class: "rd-grid" }, ...pairs));

  // The two LIVE-adjustable knobs (everything else in this drawer is fixed launch state). Posts a
  // control action; the loop re-reads the round cap at every round boundary and the concurrency
  // override before every evaluation, so a change lands safely whether the run is live (applies at
  // the next boundary/evaluation) or stopped (persists — ▶ resume continues with it). The drawer is
  // built once at open, so these inputs are never repainted by the live poll.
  const editNumber = ({ value, min, max, action, field, title }) => {
    const input = el("input", { class: "rd-edit", type: "number", min: String(min), max: String(max), value: value != null ? String(value) : null, title });
    const status = el("div", { class: "rd-editmsg" });
    const apply = async () => {
      const v = Math.floor(Number(input.value));
      if (!(v >= min && v <= max)) { status.textContent = `✗ must be ${min}–${max}`; status.className = "rd-editmsg err"; return; }
      status.textContent = "working…"; status.className = "rd-editmsg";
      try {
        const res = await apiPost("/api/control", { runId: run.id, action, [field]: v });
        status.textContent = (res.ok ? "✓ " : "✗ ") + (res.message ?? res.error ?? "");
        status.className = res.ok ? "rd-editmsg ok" : "rd-editmsg err";
        if (res.ok) ctx.reload(); // the round bar / banner repaint from fresh state on their next tick
      } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "rd-editmsg err"; }
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") apply(); });
    return el("div", { class: "rd-editwrap" },
      el("div", { class: "rd-editrow" }, input, el("button", { class: "rd-editbtn", onclick: apply }, "set")),
      status);
  };

  // The score formula, one line per sign-carrying term; legacy runs (no formula_json) reconstruct the
  // pre-v4 composite from their stored weights.
  const termLine = (t) => `${Number(t.coefficient) >= 0 ? "+" : "−"} ${Math.abs(Number(t.coefficient))} · ${t.metric}${t.normalize && t.normalize !== "none" ? `  (÷ seed ${t.metric})` : ""}`;
  const formulaLines = formula?.terms?.length
    ? formula.terms.map(termLine).join("\n")
    : `+ 1 · eval\n− ${weights.wCost ?? "?"} · cost  (÷ seed cost)\n− ${weights.wSteps ?? "?"} · steps  (÷ seed steps)`;

  const OPT_LABEL = { width: "width (K candidates / round)", pool: "pool (N genomes)", children: "children (M / generation)", crossoverRate: "crossover rate" };
  const stratPairs = [kv("strategy", run.strategy || "greedy")];
  for (const [k, v] of Object.entries(sopts)) stratPairs.push(kv(OPT_LABEL[k] ?? k, String(v)));

  ctx.openDrawer([
    el("div", { class: "dr-top" },
      el("div", { class: "dr-title" },
        el("h3", {}, "Run settings"),
        el("span", { class: `tc-status ${run.status === "complete" ? "complete" : run.status === "running" ? "running" : ""}` }, run.status || "?"))),
    section("Run",
      kv("run id", run.id, true),
      kv("skill", run.skill_name),
      kv("seed genome", run.seed_hash ? run.seed_hash.slice(0, 12) : null, true),
      kv("seed dir", spec.skillDir),
      kv("created", run.created_at ? fmtWhen(run.created_at) : null),
      kv("ended", run.ended_at ? fmtWhen(run.ended_at) : null),
      kv("round cap", editNumber({
        value: run.rounds_target != null ? run.rounds_target + 1 : null,
        min: 1, max: 999, action: "cap", field: "rounds",
        title: "Total rounds to run. Live run: picked up at the next round boundary. Stopped run: persists — ▶ resume continues toward it.",
      }))),
    section("Suites",
      kv("training (optimized on)", run.suite),
      kv("validation (gate)", run.val ?? "(none — gates on the training suite)"),
      kv("test (on-demand)", run.holdout)),
    section("Models",
      kv(models.length > 1 ? "eval models" : "eval model", models.join(", ") || null),
      kv("mutator model", run.mutator_model)),
    section("Strategy", ...stratPairs),
    section("Score formula (keep / reject)",
      kv("composite", el("pre", { class: "rd-formula" }, formulaLines)),
      kv("min improvement", spec.minImprovement),
      kv("noise gate (z)", spec.gateZ)),
    section("Execution",
      kv("replicates / task", run.replicates),
      kv("max turns / cell", spec.maxTurns),
      kv("concurrency", editNumber({
        value: run.concurrency_override ?? spec.concurrency,
        min: 1, max: 32, action: "concurrency", field: "value",
        title: `How many task cells run at once. Launched with ${spec.concurrency ?? "?"}. Live run: applies from the next evaluation (never mid-eval). Stopped run: applies on resume.`,
      })),
      kv("sandbox", hasSpec ? (spec.sandbox ?? "none") : null),
      kv("baseline (no-skill floor)", hasSpec ? (spec.floor ? "on" : "off") : null),
      kv("update meta skill every N rounds", (() => { const v = spec.metaSkillEvery ?? spec.distillEvery; return v != null ? (Number(v) === 0 ? "off" : String(v)) : null; })())),
    hasSpec ? el("details", { class: "rd-raw" },
      el("summary", {}, "raw launch spec (replayed by “add rounds”)"),
      el("pre", {}, (() => { try { return JSON.stringify(spec, null, 2); } catch { return run.launch_json; } })())) : null,
  ], null);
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
  // A round is COMPLETED only when every candidate it holds has settled — scored (composite) or
  // terminally rejected (accepted false). A row mid-mutate or mid-eval (accepted null; the seed's
  // row-first accepted-true-but-unscored) keeps its round IN FLIGHT — so the bar can never read
  // "7/7 rounds completed" while round 7 is still running (the bug this replaces: it counted every
  // round with a row, including the one being worked on).
  const settled = new Set(), open = new Set();
  for (const a of attempts) (a.accepted === false || a.composite != null ? settled : open).add(a.round);
  for (const r of open) settled.delete(r);
  const doneRounds = settled.size;
  // The in-flight round (display-named in the label): only meaningful while the loop actually runs —
  // a killed run's stray unsettled tail round is unfinished work, not live work.
  const liveRound = running && open.size ? Math.max(...open) : null;
  // runDetail doesn't compute `replayable`; the enriched runs list does — fall back to the run's own spec.
  const listed = (ctx.store.runs || []).find((r) => r.id === run.id);
  const replayable = listed ? !!listed.replayable : !!run.launch_json;
  // Resume-identity verdict (server-side zero-spend probe): 'fork' means the current script/agent/
  // suite/config bytes derive a DIFFERENT run id, so +/▶ can only fail — disable them and say why.
  const resume = ctx.store.run?.resume ?? null;

  const sig = `${run.id}|${maxRound}|${doneRounds}|${liveRound}|${cap}|${running}|${replayable}|${resume?.state ?? ""}:${resume?.derivedRunId ?? ""}`;
  if (host.dataset.sig === sig) return; // unchanged — leave the DOM (and the live animation) alone
  host.dataset.sig = sig;
  host.innerHTML = "";
  host.append(roundBar(ctx, { runId: run.id, maxRound, cap, running, replayable, doneRounds, liveRound, resume }));
}

function roundBar(ctx, { runId, maxRound, cap, running, replayable, doneRounds = null, liveRound = null, resume = null }) {
  // Rounds display 1-based (seed = round 1): internal r = 0..cap inclusive ⇒ cap + 1 rounds, shown as
  // rounds 1..cap+1. The fill spans one unit per round with a row — INCLUDING the one being worked on
  // (the animated stripes say "in progress") — but the LABEL counts only SETTLED rounds (doneRounds:
  // scored or terminally rejected) and names the live round, so the bar can never read "7/7 completed"
  // while round 7 is still running. Legacy callers without doneRounds fall back to the fill count.
  const total = Math.max(cap + 1, 1);
  const filledUnits = Math.min(Math.max((doneRounds ?? maxRound + 1) + (liveRound != null ? 1 : 0), 0), total);
  const doneUnits = Math.min(Math.max(doneRounds ?? maxRound + 1, 0), total);
  const pct = Math.max(0, Math.min(100, (filledUnits / total) * 100));
  const done = !running && doneUnits >= total;

  const fill = el("div", { class: `rc-fill${running ? " running" : done ? " done" : ""}`, style: `width:${pct.toFixed(1)}%` });
  const line = el("div", { class: "rc-line", style: `left:${pct.toFixed(1)}%` });
  // ONE centered label (replaces the old leading-edge round label + right-end cap label, which overlapped
  // as the fill neared the end): "X/Y rounds completed" while there's more to do — naming the round being
  // worked on so a full-looking bar can't read as finished — and "Y rounds completed" once they all are.
  const label = done
    ? `${total} round${total === 1 ? "" : "s"} completed`
    : `${doneUnits}/${total} rounds completed${liveRound != null ? ` · round ${dispRound(liveRound)} running` : ""}`;
  const text = el("div", { class: "rc-label" }, label);
  const bar = el("div", { class: "rc-bar", title: `${doneUnits} of ${total} rounds completed${liveRound != null ? ` · round ${dispRound(liveRound)} in progress` : ""}` }, fill, line, text);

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
  // Identity fork (resume.state === 'fork'): a resume would derive a different run id, so +/▶ can
  // only fail — disabled, with the server's reason as the tooltip. Only meaningful while parked:
  // on a RUNNING run + is a pure cap bump the live loop picks up, no respawn involved.
  const forked = !running && resume?.state === "fork" ? resume.reason : null;
  const plus = el("button", {
    class: "rc-btn", disabled: replayable && !forked ? null : "",
    title: forked ?? (replayable ? "add a round — raise the cap" : "legacy run — restart with “New run” to add rounds"),
    onclick: () => act("add"),
  }, "+");
  const toggle = running
    ? el("button", { class: "rc-btn stop", title: "stop after this round", onclick: () => act("stop") }, "■")
    : el("button", {
        class: "rc-btn resume", disabled: replayable && !forked ? null : "",
        title: forked ?? (replayable ? "resume — continue toward the cap, or add a round if it's already reached (spends tokens)" : "legacy run — restart with “New run” to resume"),
        onclick: () => act("resume"),
      }, "▶");

  return el("div", { class: "rc" },
    el("div", { class: "rc-row" },
      el("div", { class: "rc-barwrap" }, bar),
      el("div", { class: "rc-btns" }, minus, toggle, plus)),
    status);
}

// ── dynamic regions ───────────────────────────────────────────────────────────
// One-line strategy summary for the meta grid: the search topology + its width/population numbers
// (branching width K, population pool/children), parsed from the run row's strategy_opts JSON.
function strategySummary(run) {
  const s = run.strategy || "greedy";
  let o = {};
  try { o = JSON.parse(run.strategy_opts ?? "{}") || {}; } catch {}
  if (s === "branching") return `branching · width ${o.width ?? "?"}`;
  if (s === "population") return `population · pool ${o.pool ?? "?"} · ${o.children ?? "?"} children`;
  return "greedy · width 1";
}

// Repaint only the title card's dynamic parts (the skeleton + launch buttons are built once). The launch
// actions live in the static header, so they never flicker on the live poll. Signature-gated: the grid
// now holds a button (⚙ all settings), and an unconditional 1.5s rebuild could yank it mid-click.
function updateBanner(ctx) {
  const titleEl = $("#tc-title"), statusEl = $("#tc-status"), metaEl = $("#tc-meta"), nameEl = $("#tc-nameedit");
  if (!titleEl || !metaEl) return;
  // the run name is being edited (in the title's ✎ or, historically, the meta grid) — don't yank the input
  if (metaEl.querySelector(".rn-input") || nameEl?.querySelector(".rn-input")) return;
  const run = ctx.store.run?.run;
  if (!run) {
    const noneSig = `none|${ctx.store.skills.length ? "picker" : "empty"}`;
    if (metaEl.dataset.sig === noneSig) return;
    metaEl.dataset.sig = noneSig;
    titleEl.textContent = ctx.store.skills.length ? "No run selected" : "No runs yet";
    statusEl.textContent = ""; statusEl.className = "tc-status";
    if (nameEl) nameEl.innerHTML = "";
    metaEl.innerHTML = "";
    metaEl.append(el("div", { class: "tc-empty" }, ctx.store.skills.length ? "Pick a run from the top-right, or start a fresh one with ▶ New run." : "Start one with ▶ New run."));
    return;
  }
  const champ = run.champion;
  const sig = [run.id, run.name, run.skill_name, run.status, run.suite, run.val, run.holdout, run.models, run.model,
    run.mutator_model, run.strategy, run.strategy_opts, run.replicates,
    champ ? `${champ.round}|${champ.composite}` : ""].join("|");
  if (metaEl.dataset.sig === sig) return;
  metaEl.dataset.sig = sig;

  titleEl.textContent = (run.skill_name || "—") + (run.name ? ` · ${run.name}` : "");
  // The rename ✎ next to the title (pencilOnly — the name already rides in the title text above).
  if (nameEl) { nameEl.innerHTML = ""; nameEl.append(runNameEditor(ctx, run, { pencilOnly: true })); }
  statusEl.textContent = run.status || "?";
  statusEl.className = `tc-status ${run.status === "complete" ? "complete" : run.status === "running" ? "running" : ""}`;

  // Round progress now lives in the round-controller bar (updateRoundBar), so it's dropped from this grid.
  const ms = run.models ? run.models.split(",") : (run.model ? [run.model] : []);

  const pair = (k, ...v) => el("div", { class: "tc-pair" }, el("span", { class: "tc-k" }, k), el("span", { class: "tc-v" }, ...v));
  const pairs = [
    pair("run", el("span", { class: "mono" }, run.id.slice(0, 12))),
    pair("suite", run.suite || "—"),
    run.val ? pair("validation suite (gate)", run.val) : null,
    run.holdout ? pair("test suite (on-demand)", run.holdout) : null,
    pair(ms.length > 1 ? "eval models" : "eval model", ms.map(shortModel).join(", ") || "—"),
    pair("mutator model", run.mutator_model ? shortModel(run.mutator_model) : "—"),
    pair("strategy", strategySummary(run)),
    pair("replicates", String(run.replicates ?? "—")),
    champ ? pair("champion", el("b", {}, `round ${dispRound(champ.round)}`), `  ·  comp ${f4(champ.composite)}`) : null,
  ].filter(Boolean);
  metaEl.innerHTML = "";
  for (const p of pairs) metaEl.append(p);
  // "⚙ all settings" (formula, gate, execution knobs, launch spec) now lives in the round-controller row
  // next to the runner buttons (see roundBar), not in this grid.
}

function updateLaunches(ctx) {
  const host = $("#home-launches");
  if (!host) return;
  host.innerHTML = "";
  const all = ctx.store.launches || [];
  // Live progress belongs to the OPEN run only: surface the running stream just while the run you're
  // viewing is actually running. Single writer → at most one run runs at a time, so the live launch IS
  // this run; switch to a finished run and a background run's stream no longer follows you. A TEST
  // launch never marks the run 'running' (the loop isn't driving it), so it's matched by its runId.
  const openRun = ctx.store.run?.run;
  const running = all.filter((l) =>
    l.real && l.status === "running" &&
    (openRun?.status === "running" || (l.kind === "test" && l.runId === openRun?.id)));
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
  // The strip renders as soon as the run has ANY visible work — the solve phase and the no-skill
  // baseline both predate round 1 (attempts), and a fresh --solve run spends its first minutes (or
  // longer) demonstrating tasks before round 0 exists. Gating on attempts alone left that whole
  // phase on "no rounds yet" — a just-started run looked dead.
  const hasAny = detail && (detail.attempts?.length || detail.solve || detail.baseline);
  if (!hasAny) {
    tl.innerHTML = ""; cv.innerHTML = "";
    tl.append(el("div", { class: "empty" }, detail?.run?.status === "running" ? "run starting…" : "no rounds yet"));
    return;
  }

  // Persistent scroll container: build the .tree ONCE and reuse it across live polls so its scrollLeft
  // (and any in-flight drag) survives. We reconcile cards by round rather than rebuilding the strip: an
  // idle poll touches the DOM zero times — so native/trackpad scrolling is never interrupted (the bug
  // behind "live update screws with scrolling") — and a live poll rebuilds only the card that changed.
  let tree = tl.querySelector(".tree");
  if (!tree) { tl.innerHTML = ""; tree = el("div", { class: "tree" }); wireDragScroll(tree); tl.append(tree); }
  // How many eval models this run covers — sizes each card's progress bar to span ALL models' cells.
  const modelCount = detail.run?.models ? detail.run.models.split(",").length : 1;
  if (!dragging) reconcileCards(tree, detail.attempts || [], ctx, detail.baseline, modelCount, detail.solve); // mid-drag: leave cards as-is
  cv.innerHTML = "";
  cv.append(curve(detail.attempts, (round) => openNode(ctx, round), { suite: detail.run?.suite, valSuite: detail.run?.val, tests: detail.testRuns, baseline: detail.baseline, onPickTest: (seq) => openTestDrawer(ctx, seq) }));
}

// ── the test timeline strip (under the mutation timeline) ──────────────────────
// One card per test_runs entry, in click order (seq). The controls live in the title card
// (updateTestControls). Built as a PERSISTENT scroll container with click-and-drag panning and
// reconciled per card — the same pattern as the mutation timeline — so a live poll never resets the
// strip's scroll and dragging works identically.
function updateTestTimeline(ctx) {
  const host = $("#test-timeline");
  if (!host) return;
  const detail = ctx.store.run;
  const run = detail?.run;
  const tests = detail?.testRuns ?? [];

  if (!tests.length) {
    // No strip yet — the empty note, signature-gated so an idle poll leaves the DOM alone.
    const emptySig = `empty|${run?.id ?? ""}`;
    if (host.dataset.sig === emptySig) return;
    host.dataset.sig = emptySig;
    host.innerHTML = "";
    host.append(el("div", { class: "empty" }, run
      ? "no test runs yet — once you're done mutating, pick a test suite and click ▶ Run test (top card). Re-test after adding rounds and the new measurement is appended here."
      : "no run selected"));
    return;
  }

  // Persistent scroll container, built ONCE and reused across live polls so its scrollLeft (and any
  // in-flight drag) survive — same as the mutation timeline. Drag-to-pan is wired here once.
  let strip = host.querySelector(".test-tree");
  if (!strip) {
    host.innerHTML = ""; host.dataset.sig = ""; // leaving empty mode — per-card sigs drive rebuilds now
    strip = el("div", { class: "tree test-tree" });
    wireDragScroll(strip);
    host.append(strip);
  }
  const modelCount = run?.models ? run.models.split(",").length : 1;
  if (!dragging) reconcileTestCards(strip, tests, ctx, run, modelCount); // mid-drag: leave cards as-is
}

// Diff the test cards against test_runs by seq: keep unchanged cards in place (so scrolling/dragging is
// never interrupted), rebuild only those whose data changed, append new tests, drop vanished ones —
// mirroring reconcileCards for the mutation strip.
function reconcileTestCards(strip, tests, ctx, run, modelCount) {
  const existing = new Map();
  for (const child of Array.from(strip.children)) existing.set(child.dataset.seq, child);
  tests.forEach((t, i) => {
    const key = String(t.seq);
    const sig = JSON.stringify(t);
    let card = existing.get(key);
    if (!card || card.dataset.sig !== sig) {
      const fresh = testCard(t, { onClick: () => openTestDrawer(ctx, t.seq), modelCount, valSuite: run?.val ?? null });
      fresh.dataset.seq = key; fresh.dataset.sig = sig;
      if (card) strip.replaceChild(fresh, card); // swap the changed card in place
      card = fresh; existing.set(key, fresh);
    }
    const at = strip.children[i];
    if (at !== card) strip.insertBefore(card, at || null); // place/move into seq order
  });
  const wanted = new Set(tests.map((t) => String(t.seq)));
  for (const child of Array.from(strip.children)) if (!wanted.has(child.dataset.seq)) child.remove();
}

// Diff the existing cards against the attempts by round: keep unchanged cards in place (so scrolling is
// never interrupted), rebuild only those whose data changed, append new rounds, drop vanished ones. The
// signature is the full attempt JSON plus the selected flag, so anything a card renders forces a rebuild.
// The run's standalone leading cards — the solve phase ("__solve__") and the no-skill baseline
// ("__baseline__") — sit in that fixed order BEFORE round 1; they are not rounds.
// Test measurements are NOT folded in here — they live on the separate test timeline.
function reconcileCards(tree, attempts, ctx, baseline, modelCount = 1, solve = null) {
  // Leading standalone cards, each reconciled by its own signature so the live poll leaves an
  // unchanged card untouched; together they offset the round cards by `leads.length` slots.
  const leads = [];
  // The run's own status rides the solve sig: a stopped run must repaint the card to "interrupted".
  const runRunning = ctx.store.run?.run?.status === "running";
  if (solve) leads.push({ key: "__solve__", sig: `solve|${runRunning}|` + JSON.stringify(solve), make: () => solveCard(solve, { onClick: () => openSolveDrawer(ctx), runRunning }) });
  if (baseline) leads.push({ key: "__baseline__", sig: "base|" + JSON.stringify(baseline), make: () => baselineCard(baseline, { onClick: () => openBaselineDrawer(ctx), modelCount }) });
  for (const key of ["__solve__", "__baseline__"]) {
    if (!leads.some((l) => l.key === key)) tree.querySelector(`[data-round="${key}"]`)?.remove();
  }
  leads.forEach((l, i) => {
    let card = tree.querySelector(`[data-round="${l.key}"]`);
    if (!card || card.dataset.sig !== l.sig) {
      const fresh = l.make();
      fresh.dataset.round = l.key; fresh.dataset.sig = l.sig;
      if (card) tree.replaceChild(fresh, card); else tree.insertBefore(fresh, tree.children[i] || null);
      card = fresh;
    }
    if (tree.children[i] !== card) tree.insertBefore(card, tree.children[i] || null);
  });
  const offset = leads.length;

  // Group by round FIRST: a branching/population round holds multiple sibling attempts (sequence 0..M-1)
  // sharing a round number. One DOM element per ROUND (a single card for greedy, a cluster of sub-cards
  // for siblings) — so the reconcile-by-round-key + scroll-preservation machinery below is unchanged; we
  // just render a cluster instead of letting the last sibling overwrite the first. See lib/siblings.js.
  const groups = groupRounds(attempts);
  const existing = new Map();
  for (const child of Array.from(tree.children)) if (!child.dataset.round?.startsWith("__")) existing.set(child.dataset.round, child);
  groups.forEach((g, i) => {
    const key = String(g.round);
    const isSel = selectedRound === g.round;
    // Signature over ALL siblings + the selected sibling, so any child's change (or the selection moving
    // between siblings) rebuilds this cluster and nothing else.
    const sig = JSON.stringify(g.siblings) + "|" + (isSel ? selectedSeq ?? "*" : "");
    let card = existing.get(key);
    if (!card || card.dataset.sig !== sig) {
      const fresh = g.siblings.length > 1
        ? clusterCard(g, { selectedSeq: isSel ? selectedSeq : null, onPick: (round, seq) => openNode(ctx, round, seq), modelCount })
        : nodeCard(g.siblings[0], { selected: isSel, onClick: () => openNode(ctx, g.round, g.siblings[0].sequence ?? 0), modelCount });
      fresh.dataset.round = key; fresh.dataset.sig = sig;
      if (card) tree.replaceChild(fresh, card); // swap in place
      card = fresh; existing.set(key, fresh);
    }
    const at = tree.children[i + offset];
    if (at !== card) tree.insertBefore(card, at || null); // place/move into round order (after the baseline)
  });
  const wanted = new Set(groups.map((g) => String(g.round)));
  for (const child of Array.from(tree.children)) {
    if (!child.dataset.round?.startsWith("__") && !wanted.has(child.dataset.round)) child.remove();
  }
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
function openNode(ctx, round, seq = null) {
  selectedRound = round;
  selectedSeq = seq;
  openNodeDrawer(ctx, round, seq);
}
