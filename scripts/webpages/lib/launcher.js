// The "New run" launcher — a right-sidebar drawer that configures and starts a FRESH mutation run
// (run.mjs). Shared by the Home management page and the Dashboard. On success it polls for the newly
// created run row and opens it on the Dashboard (the child derives the run id, so it isn't known
// synchronously). Extracted from the old home.js so both pages can open it without importing each other.

import { el, api, apiPost, switchToggle, helpIcon } from "./util.js";
import { formulaBuilder, strategyOptions } from "./components.js";

// After a fresh launch the run id isn't known synchronously (the child derives it), so poll the runs list
// until a run that wasn't there before the launch appears, then return its id (null if it never shows —
// e.g. the child died on startup, in which case the caller falls back to a plain reload).
async function waitForNewRun(beforeIds, tries = 24, delayMs = 350) {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    let runs = [];
    try { runs = await api("/api/runs"); } catch {}
    const fresh = runs.find((r) => !beforeIds.has(r.id));
    if (fresh) return fresh.id;
  }
  return null;
}

// ── launch form (right-sidebar drawer popup) ──────────────────────────────────
export function openLaunchDrawer(ctx) {
  const cfg = ctx.store.cfg || {};
  const suites = Object.keys(cfg.suites || {});
  const models = cfg.models || [];
  const seeds = cfg.seeds || [];
  const opt = (v, label, sel) => el("option", { value: v, ...(sel ? { selected: "" } : {}) }, label ?? v);

  // Seed skill: the free-typed PATH is the source of truth (so ANY skill directory is reachable). The
  // dropdown is a shortcut listing the skills the server discovered (demo/ + config seedRoots) PLUS the
  // seed dirs of prior runs (grouped separately as "Previously run"); picking one fills the path. A live
  // ✓/✗ line confirms the path resolves to a real skill before we spend.
  const CUSTOM = "__custom__";
  const seedPath = el("input", { type: "text", placeholder: "path to a skill directory (one with a SKILL.md)", value: seeds[0]?.dir || "" });
  const seedInfo = el("div", { class: "lf-status" });
  // Keep option labels compact: a bare path (the fallback when a skill ships no description) can be very
  // long, and the browser sizes the native dropdown to its widest option — so clip the detail to a sane
  // length (the full path still shows in the ✓ line + text input once selected).
  const clip = (s, n = 64) => (s && s.length > n ? s.slice(0, n - 1) + "…" : s);
  const seedOpt = (s) => opt(s.dir, `${s.name} — ${clip(s.description || s.dir)}`, s.dir === seedPath.value);
  const discovered = seeds.filter((s) => s.source !== "run");
  const prevRun = seeds.filter((s) => s.source === "run");
  const seedSel = el("select", {},
    discovered.length ? el("optgroup", { label: "Skills" }, ...discovered.map(seedOpt)) : null,
    prevRun.length ? el("optgroup", { label: "Previously run" }, ...prevRun.map(seedOpt)) : null,
    opt(CUSTOM, seeds.length ? "Custom path…" : "Custom path… (no skills discovered)", !seeds.length));

  let seedToken = 0, seedTimer = null;
  async function validateSeed() {
    const val = seedPath.value.trim();
    seedSel.value = seeds.some((s) => s.dir === val) ? val : CUSTOM; // keep dropdown in sync with the path
    if (!val) { seedInfo.textContent = "enter a path to a skill directory"; seedInfo.className = "lf-status"; setSuiteOptions(configSuiteList()); return; }
    const my = ++seedToken;
    seedInfo.textContent = "checking…"; seedInfo.className = "lf-status";
    try {
      const r = await api(`/api/resolve-seed?path=${encodeURIComponent(val)}`);
      if (my !== seedToken) return; // a newer keystroke superseded this check
      if (r.ok) {
        seedInfo.textContent = `✓ ${r.name}${r.description ? " — " + r.description : ""}`; seedInfo.className = "lf-status ok";
        // Suites come from THIS skill's eval/ folder (its grader defines the eval fields); fall back to
        // config.suites only when the skill ships none (e.g. the demo, whose suites live in demo/suites/).
        const list = (r.suites || []).map((s) => ({ value: s.dir, label: `${s.id} · ${s.tasks} task${s.tasks === 1 ? "" : "s"}`, split: s.split }));
        setSuiteOptions(list.length ? list : configSuiteList());
      } else {
        seedInfo.textContent = "✗ " + r.error; seedInfo.className = "lf-status err";
        setSuiteOptions(configSuiteList());
      }
    } catch (e) { if (my === seedToken) { seedInfo.textContent = "✗ " + (e?.message || e); seedInfo.className = "lf-status err"; } }
  }
  seedSel.addEventListener("change", () => {
    if (seedSel.value !== CUSTOM) { seedPath.value = seedSel.value; validateSeed(); } else seedPath.focus();
  });
  seedPath.addEventListener("input", () => { clearTimeout(seedTimer); seedTimer = setTimeout(validateSeed, 250); });

  // A labelled control. `help` (optional) appends a "?" badge after the label text whose description
  // pops up on hover — the form carries no inline description text, only these tooltips.
  const lbl = (text, help) => el("span", { class: "lf-label" }, text, help ? helpIcon(help) : null);
  const field = (label, control, help) => el("label", { class: "lf-field" }, lbl(label, help), control);

  // Optional display name for the new run, stored on the run row (runs.display_name). Set AFTER launch —
  // the child derives the run id, so the name is posted once the new run row appears.
  const runName = el("input", { type: "text", maxlength: "80", placeholder: "optional — e.g. “haiku, 2× replicates”" });

  // ── training + validation suites — both AUTO-RUN every round; both REQUIRED. Each picker is FILTERED
  // to the split it selects: the training picker offers only train-split suites, the validation picker
  // only val-split suites (three-way split: train = the mutator's evidence + the headline curve;
  // validation = ranking + the KEEP/REJECT gate; test = on-demand only, in the dashboard's "Run test"
  // picker — never here). Because the two pickers draw from disjoint splits, they can never collide.
  // Suites are DRAWN FROM THE SELECTED SKILL's eval/ folder (its grader defines the eval fields);
  // validateSeed() repopulates them as the seed resolves. config.suites is the fallback for a skill that
  // ships no eval/ suites (e.g. the demo) — those carry only a name, so the split is inferred from the
  // `<prefix>-<split>-<size>` convention. Option VALUE is the suite DIR for skill suites, or the config
  // NAME for fallbacks. ──
  const suiteSel = el("select", {});
  const valSel = el("select", {});
  const inferSplit = (name) => (/(^|[-_])train([-_]|$)/.test(name) ? "train" : /(^|[-_])(val|dev)([-_]|$)/.test(name) ? "val" : /(^|[-_])test([-_]|$)/.test(name) ? "test" : null);
  const configSuiteList = () => suites.map((s) => ({ value: s, label: s, split: inferSplit(s) }));
  let pickable = []; // current non-test suite list; each picker filters it to its own split

  // Suites for one picker: those of the wanted split, plus any with no split at all (so an unknown-split
  // fallback suite is never hidden from both pickers).
  const ofSplit = (want) => pickable.filter((s) => !s.split || s.split === want);
  const fill = (sel, items, selectedValue) => {
    sel.innerHTML = "";
    for (const s of items) sel.append(opt(s.value, s.label, s.value === selectedValue));
  };

  function rebuildValOptions() {
    const prev = valSel.value;
    const avail = ofSplit("val").filter((s) => s.value !== suiteSel.value); // val-split suites, never the train pick
    if (!avail.length) {
      valSel.innerHTML = "";
      valSel.append(opt("", pickable.length ? "(no validation suite — add eval/<name>/ with split: val)" : "(none available)", true));
      return;
    }
    const pick = avail.find((s) => s.value === prev) || avail[0]; // keep the user's pick when still valid
    fill(valSel, avail, pick.value);
  }
  function setSuiteOptions(list) {
    pickable = list.filter((s) => s.split !== "test");
    const trainList = ofSplit("train");
    if (!trainList.length) { suiteSel.innerHTML = ""; suiteSel.append(opt("", "(no training suite in this skill)", true)); rebuildValOptions(); return; }
    fill(suiteSel, trainList, trainList[0].value);
    rebuildValOptions();
  }
  suiteSel.addEventListener("change", rebuildValOptions);
  setSuiteOptions(configSuiteList());
  validateSeed(); // suite selects + helpers now exist — resolve the seed and pull ITS eval suites

  // ── eval models: a multi-select (skill-eval matrix style). Every checked model is evaluated each
  // round and the gate is the AVERAGE composite across them — all models are weighted EQUALLY, so a kept
  // change must help on average. The set is order-independent; there is no primary model. ──
  const modelRows = models.map((mname) => {
    const cb = el("input", { type: "checkbox", value: mname, ...(mname === cfg.model ? { checked: "" } : {}) });
    return { mname, cb, row: el("label", { class: "lf-modelrow" }, cb, el("span", { class: "lf-modelname" }, mname)) };
  });
  const evalModelsBox = el("div", { class: "lf-modelgroup" }, ...modelRows.map((r) => r.row));
  const evalHint = el("div", { class: "lf-hint" });
  function selectedModels() { return modelRows.filter((r) => r.cb.checked).map((r) => r.mname); }
  function refreshHint() {
    const chosen = selectedModels();
    evalHint.textContent = chosen.length > 1
      ? `gate = AVERAGE composite across ${chosen.length} models (weighted equally)`
      : chosen.length === 1 ? "single model" : "select at least one model";
    evalHint.className = chosen.length ? "lf-hint" : "lf-hint err";
  }
  modelRows.forEach((r) => r.cb.addEventListener("change", refreshHint));
  refreshHint();

  const mutSel = el("select", {}, ...models.map((m) => opt(m, m, m === cfg.mutatorModel)));
  const reps = el("input", { type: "number", min: "1", max: "20", value: String(cfg.replicates ?? 5) });
  const rounds = el("input", { type: "number", min: "1", max: "50", value: String(cfg.rounds ?? 8) });
  // Three capsule switch toggles. sandbox is binary here (none ↔ omnigent), with a live state label;
  // baseline is the no-skill floor (design v3 §4 — measure the bare agent, no skill, per model at round 0,
  // report-only); artifacts keeps each round's cell files. Their state is read with `.isOn()` on submit.
  const sandboxState = el("span", { class: "tg-state" }, (cfg.sandbox || "none") === "omnigent" ? "omnigent" : "none");
  const sandboxSw = switchToggle({ checked: (cfg.sandbox || "none") === "omnigent", onChange: (on) => { sandboxState.textContent = on ? "omnigent" : "none"; } });
  const baselineSw = switchToggle({ checked: cfg.floor === true });
  // Distillation solve phase (scripts/solve.js): the mutator model solves the train tasks itself before
  // round 0 and its graded transcripts feed every briefing as expert demonstrations. Dashboard launches
  // are always --real, so config `solve: null` (auto) means ON — default the switch accordingly.
  const solveSw = switchToggle({ checked: cfg.solve !== false, onChange: () => syncSolve() });
  // Meta-skill update (pipeline §3, scripts/meta-skill.js): every N rounds an agent rebuilds the run's
  // cross-round lessons from the full attempt log and prepends them to the mutator briefing. Modeled as
  // a feature toggle (on ↔ off) with the cadence as a revealed knob — turning it on from a 0/blank
  // cadence seeds a sensible default so "on" always means a real (>0) cadence reaches the loop.
  const metaSw = switchToggle({ checked: (cfg.metaSkillEvery ?? 0) > 0, onChange: (on) => {
    if (on && !(Number(metaSkillEvery.value) >= 1)) metaSkillEvery.value = "3";
    syncMeta();
  } });
  const keepSw = switchToggle({ checked: false });
  // Scratch mode (loop.js --scratch): seed from a deterministic EMPTY stub instead of the seed
  // skill's content. The loop forces the floor off (the empty seed's round 0 IS the baseline);
  // syncScratch grays the baseline row so the form shows what the loop will actually do.
  const scratchSw = switchToggle({ checked: false, onChange: () => syncScratch() });
  const status = el("div", { class: "lf-status" });

  // ── advanced (score formula + execution) — knobs that otherwise only come from config.json. v4:
  // the formula is a linear block-builder; the strategy owns search topology. Default state matches
  // cfg.score.{wCost,wSteps} so an untouched drawer reproduces the current run id (deriveRunId only
  // folds a formula/strategy into the id when they differ from the defaults).
  const score = cfg.score || {};
  const defaultFormula = {
    terms: [
      { metric: "eval",  coefficient:  1.0, normalize: "none" },
      { metric: "cost",  coefficient: -(score.wCost ?? 0.1), normalize: "seed" },
      { metric: "steps", coefficient: -(score.wSteps ?? 0.02), normalize: "seed" },
    ],
  };
  const fb = formulaBuilder({ initial: defaultFormula });
  const minImp = el("input", { type: "number", step: "0.001", value: String(score.minImprovement ?? 0) });
  // Noise-calibrated lenient KEEP gate (pipeline §2): the mean PAIRED per-task composite delta against a
  // band of ±t·SE around minImprovement — WIN above, TIE inside (kept), LOSS below (rejected).
  // 0 disables (raw minImprovement gate).
  const gateZ = el("input", { type: "number", min: "0", step: "0.1", value: String(score.gateZ ?? 1) });
  const maxTurns = el("input", { type: "number", min: "1", max: "200", value: String(cfg.maxTurns ?? 50) });
  const concurrency = el("input", { type: "number", min: "1", max: "32", value: String(cfg.concurrency ?? 6) });
  // Meta-skill update cadence (pipeline §3): every N rounds rebuild the run's lessons from the full
  // attempt log into the mutator briefing. 0 = off (each update is one extra agent call). Unrelated
  // to the solve-phase distillation toggle below.
  const metaSkillEvery = el("input", { type: "number", min: "0", max: "50", step: "1", value: String(cfg.metaSkillEvery ?? 0) });
  // Cadence knob for the meta-skill toggle — occupies the meta-skill row's revealed-field column in the
  // options card; display:none (not visibility) so the column collapses when the toggle is off and opens
  // up when it is on.
  const metaEveryField = field("every N", metaSkillEvery, "Rebuild the meta skill (cross-round lessons from the attempt log) every N rounds.");
  const syncMeta = () => { metaEveryField.style.display = metaSw.isOn() ? "" : "none"; };
  // Solve-phase knobs — they sit ON THE SAME ROW as the distillation toggle and are SHOWN only while
  // it is on (hidden, not reset — values persist across toggles): per-task retry budget, and the abort
  // floor — any task whose best solve score stays below it fails the run before any eval spend
  // ("mutator model is not capable enough"). Each field explains itself via its hover title.
  const solveAttempts = el("input", { type: "number", min: "1", max: "10", step: "1", value: String(cfg.solveAttempts ?? 3) });
  const solveMinScore = el("input", { type: "number", min: "0", max: "1", step: "0.05", value: String(cfg.solveMinScore ?? 0.7) });
  const solveAttemptsField = field("attempts", solveAttempts, "Retry each imperfect train task up to N solve attempts.");
  const solveMinScoreField = field("min score", solveMinScore, "Abort floor — if any train task's best solve score stays below this, the run ABORTS before any eval spend.");
  // display:none (not visibility) so the distillation row's two revealed-field columns collapse when the
  // toggle is off and open up when it is on.
  const syncSolve = () => {
    const d = solveSw.isOn() ? "" : "none";
    solveAttemptsField.style.display = d;
    solveMinScoreField.style.display = d;
  };
  syncSolve();
  syncMeta();
  const numv = (input) => { const t = input.value.trim(); return t === "" ? undefined : Number(t); };

  const start = el("button", { class: "btn-primary", onclick: async () => {
    if (!modeSel.value) { status.textContent = "✗ select a mutation strategy"; status.className = "lf-status err"; return; }
    const chosen = selectedModels();
    if (!chosen.length) { status.textContent = "✗ select at least one eval model"; status.className = "lf-status err"; return; }
    if (!suiteSel.value) { status.textContent = "✗ no suite — this skill ships none in eval/; add eval/<name>/suite.md"; status.className = "lf-status err"; return; }
    if (!valSel.value) { status.textContent = "✗ pick a validation suite — ranking/gating needs its own suite, distinct from train (add a second eval/ suite, e.g. split: val)"; status.className = "lf-status err"; return; }
    if (!fb.isValid()) { status.textContent = "✗ formula must have at least one non-zero term"; status.className = "lf-status err"; return; }
    const body = {
      real: true, fresh: true, skillDir: seedPath.value.trim() || null, suite: suiteSel.value, val: valSel.value,
      models: chosen, mutatorModel: mutSel.value, replicates: Number(reps.value) || undefined,
      rounds: Number(rounds.value) || undefined, sandbox: sandboxSw.isOn() ? "omnigent" : "none", keep: keepSw.isOn(),
      // scratch forces the floor off (loop.js does too — this keeps launch_json honest for replays)
      scratch: scratchSw.isOn(),
      floor: scratchSw.isOn() ? false : baselineSw.isOn(),
      // Resolved solve boolean (never absent): launch_json then replays "Add rounds" deterministically
      // instead of re-deriving the --real auto-default. Knobs ride along only when the phase is on.
      ...(solveSw.isOn()
        ? { solve: true, solveAttempts: numv(solveAttempts), solveMinScore: numv(solveMinScore) }
        : { solve: false }),
      // v4: strategy + formula + strategyOpts replace the wCost/wSteps pair. The server-side
      // startLaunch translates them into --strategy / --strategy-opts / --formula-json for run.mjs.
      strategy: modeSel.value,
      strategyOpts: sOpts.getOpts(),
      formula: fb.getFormula(),
      // population has no incumbent gate — don't record gate knobs in its launch spec
      ...(modeSel.value === "population" ? {} : { minImprovement: numv(minImp), gateZ: numv(gateZ) }),
      // toggle governs the cadence: on → the knob value (default 3 if blank/0), off → 0 (never)
      metaSkillEvery: metaSw.isOn() ? (numv(metaSkillEvery) || 3) : 0,
      maxTurns: numv(maxTurns), concurrency: numv(concurrency),
    };
    const before = new Set((ctx.store.runs || []).map((r) => r.id));
    status.textContent = "starting…"; status.className = "lf-status";
    try {
      const res = await apiPost("/api/launch", body);
      if (!res.ok) { status.textContent = "✗ " + res.error; status.className = "lf-status err"; return; }
      status.textContent = "✓ started — opening the run…"; status.className = "lf-status ok";
      // A fresh run derives its id in the child process, so it isn't in the launch response — poll the runs
      // list until the new row appears, then select it so the timeline (with live cells) opens on this run.
      const newId = await waitForNewRun(before);
      // Name the new run (server-memory cache). Best-effort: a name is a nicety — never block opening the run.
      const nm = runName.value.trim();
      if (newId && nm) { try { await apiPost(`/api/run/${encodeURIComponent(newId)}/name`, { name: nm }); } catch {} }
      ctx.closeDrawer();
      if (newId) ctx.go("dashboard", { run: newId }); else ctx.reload();
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "lf-status err"; }
  } }, "▶ Start run");

  // ── mutation strategy (v4): three topologies, each with its own sub-form. modeSel.value is the
  // strategy id passed to the loop as --strategy; sOpts.getOpts() is the per-strategy tuning that
  // rides as --strategy-opts. Greedy is the default — it reproduces today's behavior byte-for-byte.
  const MODES = [
    { key: "greedy", label: "Hill-climb (greedy)", hint: "Single-agent greedy search: one change per round, keep only if the composite improves." },
    { key: "branching", label: "Branching (K attempts, keep best)", hint: "Decide ONE improvement objective per round, then make K independent attempts at it; keep the highest-composite attempt. K × the mutate + evaluate spend." },
    { key: "population", label: "Population (lightweight GA)", hint: "Maintain a pool of N genomes; each generation produces M children via mutate + crossover." },
  ];
  const modeSel = el("select", {}, opt("", "Select a strategy…", true), ...MODES.map((m) => opt(m.key, m.label)));
  const modeHint = el("div", { class: "lf-modehint" });
  const sOpts = strategyOptions();
  // Gate knobs are greedy/branching-only: population has no incumbent to pair against — its pool
  // truncation just keeps the N best by composite (gate.js), so min improvement / noise gate would
  // be dead inputs. Hidden (and omitted from the launch body) when population is selected.
  // The head text changes with the strategy (KEEP/REJECT gate vs. ranking), so it lives in its own span —
  // the "?" badge is a sibling that survives the text swap.
  const formulaHeadText = el("span", {}, "Score formula (KEEP / REJECT)");
  const formulaHead = el("div", { class: "lf-subhead lf-subhead-h" }, formulaHeadText,
    helpIcon("The composite objective. Each row is coefficient × metric (optionally normalized to the seed skill's value); a candidate's Δcomposite drives the KEEP/REJECT gate."));
  const gateBlock = el("div", {},
    el("div", { class: "lf-row2" },
      field("min improvement", minImp, "The center of the gate's noise band: how much a change must gain over the skill it was built on. With the noise gate on, a change is rejected only when its mean paired Δcomposite falls below the whole band; with z = 0 it must exceed this value."),
      field("noise gate (z)", gateZ, "The width of the noise band, ±t·SE of the paired per-task deltas. Above the band is a WIN, inside it a TIE (kept, but no evidence the edit helped), below it a LOSS (rejected). A change decisively worse than the best skill kept so far is rejected too. SE is the spread of the change's own deltas, pooled with the median spread of earlier rounds once there are three; t is the Student-t quantile for z: wider in early rounds, converging to z. z = 0 disables the band (raw min-improvement gate).")));
  const advanced = el("details", { class: "lf-advanced" },
    el("summary", {}, "Advanced — score formula & execution"),
    el("div", { class: "lf-reveal", style: "margin-top:.7rem" },
      formulaHead,
      fb.root,
      gateBlock,
      el("div", { class: "lf-subhead" }, "Execution"),
      el("div", { class: "lf-row2" },
        field("max turns / cell", maxTurns, "Maximum agent turns per evaluation cell before it is cut off."),
        field("concurrency", concurrency, "How many evaluation cells run in parallel."))));

  // One row of the options card: [name + "?" tooltip] | [toggle] | [revealed-field columns…]. The card
  // is a grid and each row is a subgrid, so the toggle and any fields a toggle opens up line up across
  // rows like a table. `help` is the option's description (a hover tooltip, not inline text); `extras`
  // are the fields a toggle opens up — they take the trailing columns (col 3, 4) and collapse via
  // display:none while the toggle is off.
  const optRow = (name, help, sw, extras = []) =>
    el("div", { class: "lf-optrow" },
      el("div", { class: "lf-optmeta" }, el("span", { class: "lf-optname" }, name), helpIcon(help)),
      el("div", { class: "lf-opttoggle" }, sw),
      ...extras.map((x, i) => { x.classList.add(i === 0 ? "lf-optx1" : "lf-optx2"); return x; }));

  // Built ahead of the options card so syncScratch can gray the baseline row while scratch is on
  // (the loop forces the floor off in scratch mode — round 0 of the empty seed IS the baseline).
  const baselineRow = optRow("baseline", "Measure the bare agent (no skill) once as a report-only reference — shown before round 1 and on History.", baselineSw);
  const scratchRow = optRow("from scratch", "Start from an EMPTY skill (frontmatter-only stub) instead of the seed skill's content — the mutator authors the skill from round 1, so all lift is attributable to mutation. The empty seed's round 0 doubles as the no-skill baseline, so the baseline toggle is forced off. The seed skill still names the stub and provides skill-building/goal.md.", scratchSw);
  const syncScratch = () => {
    const on = scratchSw.isOn();
    // Turning scratch on forces the floor off (loop.js does too — the empty seed's round 0 IS the
    // baseline), so flip the baseline toggle to match. Silent set → no onChange feedback loop.
    if (on) baselineSw.set(false);
    // A real `disabled` (not pointer-events) so keyboard toggling is blocked too; the row's help
    // "?" stays clickable so the user can read WHY the baseline is off.
    baselineSw.disabled = on;
    baselineSw.title = on ? "off in scratch mode — the empty seed's round 0 is the no-skill baseline" : "";
    baselineRow.style.opacity = on ? ".45" : "";
  };
  syncScratch();

  const modeSettings = el("div", { class: "lf-reveal" },
    el("div", { class: "lf-row2" },
      el("label", { class: "lf-field" }, lbl("eval models", "Every checked model is evaluated each round; the gate is the AVERAGE composite across them, weighted equally — there is no primary model."), evalModelsBox, evalHint),
      field("mutator model", mutSel, "The model that writes the skill edits and runs the solve / meta-skill phases. Optimizer-side — not a model the skill is scored on.")),
    el("div", { class: "lf-row2" },
      field("replicates", reps, "How many times each (task × model) cell is repeated; the composite averages over them to reduce noise."),
      field("rounds", rounds, "How many mutation rounds to run.")),
    sOpts.root,
    el("div", { class: "lf-subhead" }, "Options"),
    // Every option in ONE card: [name + "?" tooltip] | [toggle] | [fields the toggle opens up]. sandbox
    // shows its live mode (none/omnigent) in the field column; distillation and meta skill open real
    // knobs there. The "?" carries each option's description (see optRow); no inline description text.
    el("div", { class: "lf-optcard" },
      optRow("sandbox", "Isolate each cell build in a sandbox. omnigent needs WSL2 + omnibox installed; otherwise leave off.", sandboxSw, [sandboxState]),
      scratchRow,
      baselineRow,
      optRow("artifacts", "Keep each round's cell files after it finishes (for debugging). Off by default to save disk.", keepSw),
      optRow("distillation", "Before round 1 the mutator model solves the train tasks itself (bare, no skill); its graded transcripts feed every round's briefing as expert demonstrations. The run aborts if it can't clear the min score.", solveSw, [solveAttemptsField, solveMinScoreField]),
      optRow("meta skill", "Every N rounds an agent rebuilds cross-round lessons from the full attempt log (which kinds of edits get kept/rejected) into the mutator briefing — optimizer-side memory, never part of the genome.", metaSw, [metaEveryField])),
    advanced,
    start, status);
  modeSettings.style.display = "none";
  modeSel.addEventListener("change", () => {
    const m = MODES.find((x) => x.key === modeSel.value);
    modeHint.textContent = m ? m.hint : "";
    modeSettings.style.display = m ? "" : "none";
    if (m) sOpts.show(m.key); // swap in the per-strategy sub-form
    const pop = modeSel.value === "population";
    gateBlock.style.display = pop ? "none" : "";
    formulaHeadText.textContent = pop
      ? "Score formula (ranking — the pool keeps the N best)"
      : "Score formula (KEEP / REJECT)";
  });

  // The store the launch will write into — always the SERVED one (startLaunch pins the child with
  // --data-dir). Read from the live stores list, not cfg.store (cfg is fetched once and goes stale
  // when the store is switched).
  const activeStore = (ctx.store.stores || []).find((s) => s.active);
  const nodes = [
    el("h3", {}, "New run"),
    el("div", { class: "sub" }, "Configure and start a FRESH mutation run (run.mjs) — a new run id even if the settings match an existing run. This spends tokens."),
    activeStore ? el("div", { class: "sub" }, "writes to store: ", el("b", {}, activeStore.label)) : null,
    el("div", { class: "lf-drawer" },
      field("run name", runName, "A display name for this run, shown on Home, the Dashboard and the run picker. Display-only — never part of the run's identity. Editable later via the ✎ next to the name."),
      el("label", { class: "lf-field" }, lbl("seed skill", "Any directory containing a SKILL.md. The typed path is authoritative; the dropdown lists discovered skills and previously-run seeds. The ✓/✗ line below confirms it resolves and pulls that skill's eval/ suites."), seedSel, seedPath, seedInfo),
      el("div", { class: "lf-row2" },
        field("training suite", suiteSel, "Auto-run every round — the mutator's evidence and the headline score curve. Drawn from the selected skill's eval/ folder."),
        field("validation suite", valSel, "Auto-run every round for ranking and the KEEP/REJECT gate. Must be a different suite from training (e.g. an eval/ suite with split: val).")),
      el("div", { class: "lf-row2" },
        field("mutation mode", modeSel, "The search topology. Greedy: one change per round, kept unless the composite gets decisively worse. Branching: K attempts at one objective, keep the best. Population: a lightweight GA pool."),
        el("div", { class: "lf-field" }, el("span", { class: "lf-label" }, " "), modeHint)),
      modeSettings),
  ];
  ctx.openDrawer(nodes, null);
}
