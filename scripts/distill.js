// The meta-skill distillation step (pipeline §3): every cfg.distillEvery rounds an agent reads the
// FULL attempt log and re-writes the run's "meta skill" — cross-round lessons about which KINDS of
// edits get kept/rejected on this suite. Distinct from the change history (a raw per-attempt log the
// briefing truncates): the lessons compound, and every future mutation — including parallel
// branching/population candidates, which have no cross-sibling memory — inherits them via the
// briefing. The meta text lives on the run row (runs.meta_md), OUTSIDE the genome: never evaluated,
// never deployed, never in the skill hash.
//
//   <bin> distill --history <log.md> --out <meta.md> [--model <id>] [--log <file>]
//   -> writes the distilled lessons markdown to <out>
//
// Re-distilled FROM SCRATCH each time (the prompt carries the full log, never the previous meta) —
// the design doc's mitigation for a wrong lesson fossilizing through incremental edits. Uses the
// same mutator binary/model as mutate.js (distillation is optimizer-side work, so the mutator-model
// knob covers it) and the same launcher/watchdog contract.

import fs from "node:fs";
import { binInvocation } from "./mutate.js";

export async function distill(historyFile, outFile, { model = null, launcher, timeoutMs, heartbeatMs } = {}) {
  if (!launcher) throw new Error("distill(): opts.launcher is required");
  try { fs.rmSync(outFile, { force: true }); } catch {}
  const logPath = `${outFile}.log`;
  const extra = ["distill", "--history", historyFile, "--out", outFile, "--log", logPath];
  if (model) extra.push("--model", model);
  const { cmd, args } = binInvocation(extra);
  const { code, stderr, timedOut } = await launcher.run(cmd, args, { timeoutMs, heartbeatMs, heartbeatFile: logPath });

  let text = null;
  try { text = fs.readFileSync(outFile, "utf-8").trim() || null; } catch {}
  const ok = code === 0 && !!text;
  let reason = null;
  if (!ok) {
    const detail = (stderr || "").trim().slice(-300);
    if (timedOut) reason = `distill timed out (killed)${detail ? `: ${detail}` : ""}`;
    else if (code !== 0) reason = `distill exited ${code}${detail ? `: ${detail}` : ""}`;
    else reason = `distill exited 0 but wrote no lessons${detail ? `: ${detail}` : ""}`;
  }
  return { ok, text, reason };
}
