// The "New run" launcher — a right-sidebar drawer that configures and starts a FRESH mutation run
// (run.mjs). Shared by the Home management page and the Dashboard. On success it polls for the newly
// created run row and opens it on the Dashboard (the child derives the run id, so it isn't known
// synchronously). Extracted from the old home.js so both pages can open it without importing each other.

import { el, api, apiPost, switchToggle } from "./util.js";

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
        const list = (r.suites || []).map((s) => ({ value: s.dir, label: `${s.id} · ${s.split || "?"} · ${s.tasks} task${s.tasks === 1 ? "" : "s"}`, split: s.split }));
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

  const field = (label, control) => el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, label), control);

  // ── train & report — suites are DRAWN FROM THE SELECTED SKILL's eval/ folder (its grader defines the
  // eval fields). validateSeed() repopulates these as the seed resolves; config.suites is the fallback for
  // a skill that ships no eval/ suites (e.g. the demo, whose suites live in demo/suites/). Option VALUE is
  // the suite DIR (a path the loop resolves directly) for skill suites, or the config NAME for fallbacks. ──
  const suiteSel = el("select", {});
  const holdoutSel = el("select", {});
  const configSuiteList = () => suites.map((s) => ({ value: s, label: s, split: null }));
  function setSuiteOptions(list) {
    suiteSel.innerHTML = ""; holdoutSel.innerHTML = "";
    if (!list.length) { suiteSel.append(opt("", "(skill ships no eval/ suites)", true)); holdoutSel.append(opt("", "(none)", true)); return; }
    const train = list.find((s) => s.split === "train") || list[0];
    const test = list.find((s) => s.split === "test");
    for (const s of list) suiteSel.append(opt(s.value, s.label, s.value === train.value));
    holdoutSel.append(opt("", "(none)", !test));
    for (const s of list) holdoutSel.append(opt(s.value, s.label, !!test && s.value === test.value));
  }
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
  const keepSw = switchToggle({ checked: false });
  const status = el("div", { class: "lf-status" });

  // ── advanced (composite gate + execution) — knobs that otherwise only come from config.json. The
  // composite gate (wCost, wSteps, minImprovement) defines KEEP/REJECT; tuning it here is per-run, and
  // changing the weights forks a new optimization (they're part of the run identity). Defaults mirror cfg.
  const score = cfg.score || {};
  const wCost = el("input", { type: "number", min: "0", step: "0.01", value: String(score.wCost ?? 0.1) });
  const wSteps = el("input", { type: "number", min: "0", step: "0.01", value: String(score.wSteps ?? 0.02) });
  const minImp = el("input", { type: "number", step: "0.001", value: String(score.minImprovement ?? 0) });
  const maxTurns = el("input", { type: "number", min: "1", max: "200", value: String(cfg.maxTurns ?? 50) });
  const concurrency = el("input", { type: "number", min: "1", max: "32", value: String(cfg.concurrency ?? 6) });
  const numv = (input) => { const t = input.value.trim(); return t === "" ? undefined : Number(t); };

  const start = el("button", { class: "btn-primary", onclick: async () => {
    if (!modeSel.value) { status.textContent = "✗ select a mutation mode"; status.className = "lf-status err"; return; }
    const chosen = selectedModels();
    if (!chosen.length) { status.textContent = "✗ select at least one eval model"; status.className = "lf-status err"; return; }
    if (!suiteSel.value) { status.textContent = "✗ no suite — this skill ships none in eval/; add eval/<name>/suite.md"; status.className = "lf-status err"; return; }
    const body = {
      real: true, fresh: true, skillDir: seedPath.value.trim() || null, suite: suiteSel.value, holdout: holdoutSel.value || null,
      models: chosen, mutatorModel: mutSel.value, replicates: Number(reps.value) || undefined,
      rounds: Number(rounds.value) || undefined, sandbox: sandboxSw.isOn() ? "omnigent" : "none", keep: keepSw.isOn(),
      floor: baselineSw.isOn(),
      wCost: numv(wCost), wSteps: numv(wSteps), minImprovement: numv(minImp),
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
      ctx.closeDrawer();
      if (newId) ctx.go("dashboard", { run: newId }); else ctx.reload();
    } catch (e) { status.textContent = "✗ " + (e?.message || e); status.className = "lf-status err"; }
  } }, "▶ Start run");

  // ── mutation mode: choosing a mode progressively reveals that mode's settings (only one mode today). ──
  const MODES = [{ key: "hillclimb", label: "Hill-climb (greedy · composite)", hint: "Single-agent greedy search: each round makes one change and keeps it only if the composite improves." }];
  const modeSel = el("select", {}, opt("", "Select a mutation mode…", true), ...MODES.map((m) => opt(m.key, m.label)));
  const modeHint = el("div", { class: "lf-modehint" });
  const advanced = el("details", { class: "lf-advanced" },
    el("summary", {}, "Advanced — composite gate & execution"),
    el("div", { class: "lf-reveal", style: "margin-top:.7rem" },
      el("div", { class: "lf-subhead" }, "Composite gate (KEEP / REJECT)"),
      el("div", { class: "lf-row2" }, field("cost weight (wCost)", wCost), field("step weight (wSteps)", wSteps)),
      el("div", { class: "lf-row2" },
        field("min improvement", minImp),
        el("div", { class: "lf-field" }, el("span", { class: "lf-label" }, " "),
          el("div", { class: "lf-hint" }, "a change is KEPT only if it raises the composite by more than this"))),
      el("div", { class: "lf-subhead" }, "Execution"),
      el("div", { class: "lf-row2" }, field("max turns / cell", maxTurns), field("concurrency", concurrency))));

  // A capsule-toggle field (label + sliding switch, one small sub-line below). The three sit side by side
  // on one row; the longer explanation rides along as the card's hover title.
  const toggleField = (label, sw, sub, title) => el("div", { class: "lf-field lf-switchrow", title },
    el("div", { class: "lf-switchrow-head" }, el("span", { class: "lf-label" }, label), sw),
    sub ? el("div", { class: "lf-switch-sub" }, sub) : null);

  const modeSettings = el("div", { class: "lf-reveal" },
    el("div", { class: "lf-row2" },
      el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "eval models"), evalModelsBox, evalHint),
      field("mutator model", mutSel)),
    el("div", { class: "lf-row2" }, field("replicates", reps), field("rounds", rounds)),
    el("div", { class: "lf-subhead" }, "Options"),
    el("div", { class: "lf-switches" },
      toggleField("sandbox", sandboxSw, sandboxState, "isolate cell builds (omnigent needs WSL2 + omnibox)"),
      toggleField("baseline", baselineSw, "no-skill reference", "measure the bare agent (no skill) as a reference — report-only, shown standalone before round 1 and on History"),
      toggleField("artifacts", keepSw, "keep cell files", "keep each round's cell files after it finishes (debugging)")),
    advanced,
    start, status);
  modeSettings.style.display = "none";
  modeSel.addEventListener("change", () => {
    const m = MODES.find((x) => x.key === modeSel.value);
    modeHint.textContent = m ? m.hint : "";
    modeSettings.style.display = m ? "" : "none";
  });

  const nodes = [
    el("h3", {}, "New run"),
    el("div", { class: "sub" }, "Configure and start a FRESH mutation run (run.mjs) — a new run id even if the settings match an existing run. This spends tokens."),
    el("div", { class: "lf-drawer" },
      el("label", { class: "lf-field" }, el("span", { class: "lf-label" }, "seed skill"), seedSel, seedPath, seedInfo),
      el("div", { class: "lf-row2" }, field("suite (train)", suiteSel), field("holdout (report-only)", holdoutSel)),
      el("div", { class: "lf-row2" }, field("mutation mode", modeSel),
        el("div", { class: "lf-field" }, el("span", { class: "lf-label" }, " "), modeHint)),
      modeSettings),
  ];
  ctx.openDrawer(nodes, null);
}
