// The mutation step: a SINGLE agent makes one focused change. It reads the incumbent skill and the
// rendered change history (so it learns from prior kept/rejected attempts), edits the skill into
// outDir, and reports a JSON {summary, reasoning} describing what it changed and why. Driven by the
// mutator binary behind SKILL_EVAL_MUTATOR_BIN (a deterministic fake for tests, or claude-mutator.mjs
// which drives `claude -p` for real).
//
//   <bin> mutate --in <incumbent> --out <candidate> --history <briefing.md> [--model <id>]
//   -> edits files in <candidate>, prints {"summary": "...", "reasoning": "..."} on the last line

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export const MUTATOR_BIN = process.env.SKILL_EVAL_MUTATOR_BIN || "claude";

function binInvocation(extra) {
  if (/\.(mjs|cjs|js)$/i.test(MUTATOR_BIN)) return { cmd: process.execPath, args: [MUTATOR_BIN, ...extra] };
  return { cmd: MUTATOR_BIN, args: extra };
}

export async function mutate(incumbentDir, outDir, { historyFile = null, model = null, timeoutMs = 300000 } = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const extra = ["mutate", "--in", incumbentDir, "--out", outDir];
  if (historyFile) extra.push("--history", historyFile);
  if (model) extra.push("--model", model);
  const { cmd, args } = binInvocation(extra);

  const { code, out, err } = await new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let o = "";
    let e = "";
    const t = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, timeoutMs);
    child.stdout.on("data", (d) => (o += d));
    child.stderr.on("data", (d) => (e += d));
    child.on("exit", (c) => {
      clearTimeout(t);
      resolve({ code: c ?? 1, out: o, err: e });
    });
    child.on("error", (er) => {
      clearTimeout(t);
      resolve({ code: 1, out: o, err: String(er) });
    });
  });

  const ok = code === 0 && fs.existsSync(path.join(outDir, "SKILL.md"));
  let summary = null;
  let reasoning = null;
  try {
    const j = JSON.parse(out.trim().split(/\r?\n/).filter(Boolean).pop() || "{}");
    summary = typeof j.summary === "string" ? j.summary : null;
    reasoning = typeof j.reasoning === "string" ? j.reasoning : null;
  } catch {
    /* no structured record — the loop still has the genome diff */
  }
  return { ok, dir: outDir, summary, reasoning, reason: ok ? null : `mutate exited ${code}: ${err.slice(0, 200)}` };
}
