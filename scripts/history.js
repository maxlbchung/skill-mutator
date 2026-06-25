// The change history — the mutator's memory and the run's audit log. A JSON file under the run's
// DATA_DIR, one entry per round: the change, the agent's reasoning, the per-metric scores AND deltas
// (eval / cost / steps / composite), and the verdict (KEPT / REJECTED). The next round's agent is
// shown this trail so it can build on what worked and avoid what regressed. Files are truth: the
// incumbent and the resume point are both derived from this log.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./skill-eval.js";

const FILE = path.join(DATA_DIR, "history.json");

export function loadHistory() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf-8"));
  } catch {
    return { meta: null, entries: [] };
  }
}

export function saveHistory(h) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(h, null, 2) + "\n");
}

export function appendEntry(h, entry) {
  h.entries.push(entry);
  saveHistory(h);
}

// The incumbent = the most recent KEPT genome (the seed counts as kept), or null if empty.
export function currentIncumbent(h) {
  for (let i = h.entries.length - 1; i >= 0; i--) if (h.entries[i].accepted) return h.entries[i];
  return null;
}

const f4 = (x) => (x == null ? "n/a" : Number(x).toFixed(4));
const sd = (x) => (x == null ? "n/a" : (Number(x) >= 0 ? "+" : "") + Number(x).toFixed(4));

// Render the history as the mutator agent's briefing: the objective, the incumbent's current scores,
// and the full trail (kept + rejected, with the per-metric deltas so the agent can see exactly which
// metric a change moved).
export function renderForAgent(h) {
  const inc = currentIncumbent(h);
  const L = [];
  L.push("# Objective");
  L.push(
    "Improve this skill to MAXIMIZE a composite score. Priority order: (1) eval score — most important; " +
      "(2) COST — lower is better; (3) STEP COUNT — lower is better. A change is KEPT only if it raises the " +
      "composite score, so a small eval gain beats a cost saving, but among eval-neutral changes the cheaper " +
      "/ fewer-step one wins."
  );
  if (inc) {
    L.push("");
    L.push(`# Current skill scores (incumbent — round ${inc.round})`);
    L.push(`- eval:      ${f4(inc.scores.eval)}`);
    L.push(`- cost:      ${f4(inc.scores.cost)}`);
    L.push(`- steps:     ${f4(inc.scores.steps)}`);
    L.push(`- composite: ${f4(inc.scores.composite)}`);
  }
  L.push("");
  L.push("# Change history (oldest first)");
  if (!h.entries.length) L.push("(none yet)");
  for (const e of h.entries) {
    const verdict = e.round === 0 ? "SEED" : e.accepted ? "KEPT" : "REJECTED";
    L.push("");
    L.push(`## round ${e.round} — ${verdict}`);
    if (e.summary) L.push(`change: ${e.summary}`);
    if (e.reasoning) L.push(`reasoning: ${e.reasoning}`);
    if (e.deltas)
      L.push(
        `delta vs incumbent: eval ${sd(e.deltas.eval)}, cost ${sd(e.deltas.cost)}, steps ${sd(e.deltas.steps)}, ` +
          `composite ${sd(e.deltas.composite)}`
      );
    if (e.note) L.push(`note: ${e.note}`);
  }
  L.push("");
  L.push(
    "Make ONE focused change to the skill that you expect to raise the composite score. Do NOT repeat a change " +
      "that was REJECTED above. Never leave a broken reference (a pointer to a file you removed)."
  );
  return L.join("\n");
}
