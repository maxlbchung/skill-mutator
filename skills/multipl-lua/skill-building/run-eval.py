#!/usr/bin/env python3
# Grader for the lua-* suites: run a delivered Lua function against hidden checks.
#
# Suite runner contract (scripts/eval/suite.js + runner.js). Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the hidden checks are fixtures/<task-id>/tests.lua — a chunk
# returning function(candidate) -> list of thunks, one per upstream assertion, built at
# suite-build time. The deliverable <cell-cwd>/output/solution.lua is loaded as its own chunk
# with `return <function name>` added, so a `local function` is found, and each check runs in
# its own pcall under an instruction and memory limit. Scoring:
#   pass_rate = passed/total  (continuous partial credit; one crashing or endless check fails
#               only itself)
#   solved    = 1.0 iff every check passes
# The deliverable may print anything and may end with its own `return` (module idiom).
#
# The checks and a per-run random key reach the DRIVER on a stdin pipe, consumed before any
# delivered code runs; only a result line carrying the key counts, so printing a fake result or
# exiting early scores 0. (Not airtight: code that patches the interpreter deeply enough could
# still interfere. The debug library is removed for that reason.)
#
# A bad deliverable (missing, a directory, not UTF-8, not compiling, crashing, too slow) scores 0
# under the same two test names. Exit code 3 with NO result means the setup is at fault (no Lua
# >= 5.3, answer key missing or broken): retried by the harness, never scored.

import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

SOLUTION = "solution.lua"
TIMEOUT_SEC = 120              # whole run; the per-check limit normally acts long before
CHECK_INSTRUCTIONS = 500_000_000   # per check: a few seconds of pure Lua
CHECK_MEMORY_KB = 1_000_000
MAX_OUTPUT = 50_000_000        # bytes of stdout or stderr; past it the run is killed

_FALLBACK_LUA = os.path.join(
    os.environ.get("LOCALAPPDATA", ""),
    "Microsoft", "WinGet", "Packages",
    "DEVCOM.Lua_Microsoft.Winget.Source_8wekyb3d8bbwe", "bin", "lua.exe")

DRIVER = r"""
local fname, limit, limit_kb = arg[1], tonumber(arg[2]), tonumber(arg[3])
local key, tests = io.read("l"), io.read("a")
local out, write, flush = io.stdout, io.stdout.write, io.stdout.flush
local pcall, load, error, format, tostring, exit = pcall, load, error, string.format, tostring, os.exit
local sethook, count = debug.sethook, collectgarbage
local function finish(kind, text)
  sethook()
  write(out, "\n", key, " ", kind, " ", text, "\n")
  flush(out)
  exit(0)
end
if not load("return 7 // 2") then finish("infra", _VERSION .. " is too old, need Lua 5.3+") end
local env = {}   -- the checks keep their own globals: the solution may redefine `assert` and friends
for k, v in pairs(_G) do env[k] = v end
local make, err = load(tests, "=tests", "t", env)
if make then make, err = select(2, pcall(make)) end
if type(make) ~= "function" then finish("infra", "tests chunk is broken: " .. tostring(err or make)) end
debug, package.loaded.debug, arg = nil, nil, nil

local STEP = 1000000
local function guarded(f)
  local steps = 0
  sethook(function()
    steps = steps + STEP
    if steps > limit then error("instruction limit", 0) end
    if count("count") > limit_kb then error("memory limit", 0) end
  end, "", STEP)
  local ok, a = pcall(f)
  sethook()
  return ok, a
end

local f = io.open("solution.lua", "rb")
local src = f:read("a")
f:close()
local tail = "\nreturn " .. fname
local chunk, why = load(src .. tail, "=solution.lua")
if not chunk and load(src) then   -- it ends with its own `return ...`: cut that statement off
  for i = #src, 1, -1 do
    if src:sub(i, i + 5) == "return" and (i == 1 or src:sub(i - 1, i - 1) == "\n") then
      chunk = load(src:sub(1, i - 1) .. tail, "=solution.lua")
      break
    end
  end
end
local ok, candidate = false, why
if chunk then ok, candidate = guarded(chunk) end
local checks = make(ok and candidate or nil)
if not ok then finish("0/" .. #checks, tostring(candidate)) end
if candidate == nil then finish("0/" .. #checks, "no top-level function " .. fname) end
local pass, first = 0, nil
for i = 1, #checks do
  local good, e = guarded(checks[i])
  if good then pass = pass + 1 else first = first or format("check %d: %s", i, tostring(e)) end
end
finish(pass .. "/" .. #checks, first or "ok")
"""


def infra(why):
    print("INFRA: " + why, file=sys.stderr)
    sys.exit(3)


def lua_exe():
    exe = os.environ.get("LUA_EXE") or shutil.which("lua") or _FALLBACK_LUA
    if not os.path.exists(exe) and not shutil.which(exe):
        infra("lua interpreter not found — install Lua 5.4 or set LUA_EXE")
    return exe


def run_driver(cmd, cwd, payload, timeout):
    """Run cmd with payload on a stdin pipe and output going to files (a print loop must not
    fill our memory). Returns (stdout, stderr, note); note is None unless it was killed."""
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        try:
            p = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=out, stderr=err)
        except OSError as e:
            infra("cannot start %s: %s" % (cmd[0], e))
        try:
            p.stdin.write(payload.encode("utf-8"))
            p.stdin.close()
        except OSError:
            pass
        deadline, note = time.monotonic() + timeout, None
        while note is None:
            try:
                p.wait(0.05)
                break
            except subprocess.TimeoutExpired:
                if time.monotonic() > deadline:
                    note = "timeout (%ds)" % timeout
                elif max(os.fstat(f.fileno()).st_size for f in (out, err)) > MAX_OUTPUT:
                    note = "output limit"
        if note:
            p.kill()
            p.wait()
        out.seek(max(0, os.fstat(out.fileno()).st_size - 100_000))
        err.seek(0)
        return out.read().decode("utf-8", "replace"), err.read(2000).decode("utf-8", "replace"), note


def run_checks(solution_text, tests_text, fn, count):
    """Run one solution against one task's checks. Returns (passed, note)."""
    key = secrets.token_hex(16)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        for name, text in (("driver.lua", DRIVER), (SOLUTION, solution_text)):
            with open(os.path.join(tmp, name), "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
        out, err, note = run_driver(
            [lua_exe(), "driver.lua", fn, str(CHECK_INSTRUCTIONS), str(CHECK_MEMORY_KB)],
            tmp, key + "\n" + tests_text, TIMEOUT_SEC)
    if note:
        return 0, note
    line = next((ln for ln in reversed(out.splitlines()) if ln.startswith(key + " ")), None)
    if line is None:
        return 0, "ended before the checks finished: " + (err.strip()[:200] or "no output")
    _, tally, why = line.split(" ", 2)
    if tally == "infra":
        infra(why)
    passed, total = map(int, tally.split("/"))
    if total != count:
        infra("tests chunk has %d checks, meta.json says %d" % (total, count))
    return passed, why[:200]


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: run-eval.py <task-id> <cell-cwd> <result-path>")
    task_id, cell_cwd, result_path = sys.argv[1], sys.argv[2], sys.argv[3]

    fdir = os.path.join("fixtures", task_id)
    try:
        with open(os.path.join(fdir, "tests.lua"), encoding="utf-8") as f:
            tests = f.read()
        with open(os.path.join(fdir, "meta.json"), encoding="utf-8") as f:
            meta = json.load(f)
        fn, total = meta["function"], int(meta["checks"])
        assert tests.strip() and total > 0
    except (OSError, ValueError, KeyError, TypeError, AssertionError) as e:
        infra("answer key in %s is missing or broken: %r" % (fdir, e))

    solution = os.path.join(cell_cwd, "output", SOLUTION)
    passed = 0
    if not os.path.isfile(solution):
        note = "output/%s not found" % SOLUTION
    else:
        try:
            with open(solution, encoding="utf-8-sig") as f:  # tolerate a BOM
                text = f.read()
        except UnicodeDecodeError as e:
            note = "output/%s is not UTF-8: %s" % (SOLUTION, e)
        else:
            passed, note = run_checks(text, tests, fn, total)

    summary = "%d/%d checks passed" % (passed, total) + ("" if note == "ok" else " — " + note)
    result = {
        "schemaVersion": 1,
        "tests": [
            {"name": "pass_rate", "score": round(passed / total, 6), "detail": summary},
            {"name": "solved", "score": 1.0 if passed == total else 0.0, "detail": summary},
        ],
    }
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)


if __name__ == "__main__":
    main()
