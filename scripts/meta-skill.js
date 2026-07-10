// The meta-skill update step (pipeline §3): every cfg.metaSkillEvery rounds an agent reads the
// FULL attempt log and re-writes the run's "meta skill" — cross-round lessons about which KINDS of
// edits get kept/rejected on this suite. Distinct from the change history (a raw per-attempt log the
// briefing truncates): the lessons compound, and every future mutation — including parallel
// branching/population candidates, which have no cross-sibling memory — inherits them via the
// briefing. The meta text lives on the run row (runs.meta_md), OUTSIDE the genome: never evaluated,
// never deployed, never in the skill hash. (Not to be confused with the solve-phase distillation:
// this is optimizer-side memory about the EDIT PROCESS, not task-solving method for the skill.)
//
//   <bin> meta --history <log.md> --out <meta.md> [--model <id>] [--log <file>]
//   -> writes the lessons markdown to <out>
//
// Rebuilt FROM SCRATCH each time (the prompt carries the full log, never the previous meta) —
// the design doc's mitigation for a wrong lesson fossilizing through incremental edits. Uses the
// same mutator binary/model as mutate.js (this is optimizer-side work, so the mutator-model knob
// covers it) and the same launcher/watchdog contract.

import fs from "node:fs";
import path from "node:path";
import { binInvocation } from "./mutate.js";

export async function updateMetaSkill(historyFile, outFile, { model = null, launcher, timeoutMs, heartbeatMs } = {}) {
  if (!launcher) throw new Error("updateMetaSkill(): opts.launcher is required");
  try { fs.rmSync(outFile, { force: true }); } catch {}
  const logPath = `${outFile}.log`;
  const extra = ["meta", "--history", historyFile, "--out", outFile, "--log", logPath];
  if (model) extra.push("--model", model);
  const { cmd, args } = binInvocation(extra);
  // cwd = the dir holding history/out/log (WORK_DIR) — like mutate's container bind, it keeps every
  // path this step touches inside one launcher-visible directory for the sandboxed modes.
  const { code, stderr, timedOut } = await launcher.run(cmd, args, { cwd: path.dirname(path.resolve(outFile)), timeoutMs, heartbeatMs, heartbeatFile: logPath });

  let text = null;
  try { text = fs.readFileSync(outFile, "utf-8").trim() || null; } catch {}
  const ok = code === 0 && !!text;
  let reason = null;
  if (!ok) {
    const detail = (stderr || "").trim().slice(-300);
    if (timedOut) reason = `meta-skill update timed out (killed)${detail ? `: ${detail}` : ""}`;
    else if (code !== 0) reason = `meta-skill update exited ${code}${detail ? `: ${detail}` : ""}`;
    else reason = `meta-skill update exited 0 but wrote no lessons${detail ? `: ${detail}` : ""}`;
  }
  return { ok, text, reason };
}
