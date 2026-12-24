// reap.js pickVictims: the pure decision core of the leaked-process reaper (the 2026-07-08 commit
// exhaustion — a Bash-timeout-orphaned `python output/solution.py` accumulating 18.7 GB). Kill iff
// ATTRIBUTABLE (a python interpreter whose cmdline references solution.py or the data dir) AND
// either ORPHANED (parent gone, or the parent's pid was reused by a younger process) or OVER THE
// COMMIT CAP (even with a live parent — nothing legitimate needs that much). Everything else —
// live modest processes, node processes (the detached dashboard is a legitimate orphan),
// unattributable cmdlines — must survive.
import test from "node:test";
import assert from "node:assert/strict";
import { pickVictims } from "../scripts/reap.js";

const T0 = 1_000_000; // creation stamps only need to be mutually comparable
const GB = 1024 ** 3;
const proc = (pid, ppid, name, cmd, { started = T0, commit = 50 * 1024 * 1024 } = {}) =>
  ({ pid, ppid, name, cmd, started, commit });

test("an orphaned python running solution.py (relative cmdline, dead parent) is picked", () => {
  const procs = [
    proc(10, 1, "System", "system", { started: T0 - 100 }),
    // parent pid 555 does not exist in the snapshot → orphan
    proc(20, 555, "python.exe", "python.exe output/solution.py"),
  ];
  const victims = pickVictims(procs);
  assert.deepEqual(victims.map((p) => [p.pid, p.reason]), [[20, "orphaned"]]);
});

test("an orphan is attributable by its agent's temp workspace, whatever the script is called", () => {
  const cmds = [
    `python.exe C:\\Users\\me\\AppData\\Local\\Temp\\work-Ab12Cd\\project\\output\\run.py`,
    `python.exe C:/Users/me/AppData/Local/Temp/work-Ab12Cd/project/run.py`,
    `python.exe C:\\code\\work-notes\\project\\run.py`, // someone's own
    `python.exe C:\\code\\work-Ab12Cd\\project-x\\run.py`,
  ];
  assert.deepEqual(pickVictims(cmds.map((c, i) => proc(20 + i, 555, "python.exe", c))).map((p) => p.pid), [20, 21]);
});

test("a modest python with a LIVE parent is never picked (in-flight builds and graders)", () => {
  const procs = [
    proc(30, 1, "node.exe", "node supervisor.js --cell-dir X", { started: T0 - 10 }),
    proc(31, 30, "python.exe", "python run-eval.py output/solution.py"), // grader, parent alive
  ];
  assert.deepEqual(pickVictims(procs, { maxBytes: 4 * GB }), []);
});

test("PID reuse counts as orphaned: the 'parent' started AFTER the child", () => {
  const procs = [
    proc(40, 1, "chrome.exe", "chrome", { started: T0 + 500 }), // wears the dead parent's pid, but is younger
    proc(41, 40, "python.exe", "python solution.py", { started: T0 }),
  ];
  assert.deepEqual(pickVictims(procs).map((p) => [p.pid, p.reason]), [[41, "orphaned"]]);
});

test("an ATTACHED runaway over the commit cap is picked — it must not get to wait for its Bash timeout", () => {
  const procs = [
    proc(45, 1, "bash.exe", "bash -c ...", { started: T0 - 10 }), // live parent (agent's shell)
    proc(46, 45, "python.exe", "python output/solution.py", { commit: 6 * GB }),
  ];
  assert.deepEqual(pickVictims(procs, { maxBytes: 4 * GB }).map((p) => [p.pid, p.reason]), [[46, "over-cap"]]);
});

test("the commit cap never applies without attribution, and never below the cap", () => {
  const procs = [
    proc(47, 1, "bash.exe", "bash", { started: T0 - 10 }),
    proc(48, 47, "python.exe", "python C:\\Users\\max\\science\\bigmodel.py", { commit: 60 * GB }), // huge but not ours
    proc(49, 47, "python.exe", "python output/solution.py", { commit: 3 * GB }), // ours but modest
  ];
  assert.deepEqual(pickVictims(procs, { maxBytes: 4 * GB }), []);
});

test("no maxBytes → orphan rule only (an attached runaway is spared)", () => {
  const procs = [
    proc(55, 1, "bash.exe", "bash", { started: T0 - 10 }),
    proc(56, 55, "python.exe", "python solution.py", { commit: 20 * GB }),
  ];
  assert.deepEqual(pickVictims(procs), []);
});

test("orphaned NODE processes are never picked (the detached dashboard is a legitimate orphan)", () => {
  const procs = [proc(50, 999, "node.exe", "node scripts/server.js solution.py-ish data", { commit: 20 * GB })];
  assert.deepEqual(pickVictims(procs, { maxBytes: 4 * GB }), []);
});

test("an orphaned python UNRELATED to the store is never picked", () => {
  const procs = [
    proc(60, 999, "python.exe", "python C:\\Users\\max\\jupyter\\kernel.py"),
    proc(61, 999, "python.exe", null), // no cmdline (access denied) → unattributable → spare it
  ];
  assert.deepEqual(pickVictims(procs, { roots: ["D:\\store\\data"] }), []);
});

test("an orphaned python whose cmdline references the data dir is picked (either slash style)", () => {
  const roots = ["D:\\store\\data"];
  const procs = [
    proc(70, 999, "python.exe", 'python "D:\\store\\data\\evals\\x\\cells\\y\\output\\runner.py"'),
    proc(71, 999, "pythonw.exe", "pythonw D:/store/data/solve/r/attempt-0/thing.py"),
  ];
  assert.deepEqual(pickVictims(procs, { roots }).map((p) => p.pid).sort(), [70, 71]);
});

test("case-insensitive on names, patterns, and roots", () => {
  const procs = [proc(80, 999, "PYTHON.EXE", "PYTHON OUTPUT/SOLUTION.PY")];
  assert.deepEqual(pickVictims(procs).map((p) => p.pid), [80]);
});

test("a null commit (access denied) never triggers the cap", () => {
  const procs = [
    proc(90, 1, "bash.exe", "bash", { started: T0 - 10 }),
    proc(91, 90, "python.exe", "python solution.py", { commit: null }),
  ];
  assert.deepEqual(pickVictims(procs, { maxBytes: 4 * GB }), []);
});
