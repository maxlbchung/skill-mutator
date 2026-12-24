#!/usr/bin/env python3
# Grader for the rkt-* suites: run a delivered Racket function against hidden checks.
#
# Suite runner contract (scripts/eval/suite.js + runner.js). Invoked as:
#   run-eval.py <task-id> <cell-cwd> <result-path>
# CWD is the suite snapshot; the hidden checks are fixtures/<task-id>/tests.rkt — forms whose
# last one is (lambda (candidate) (list thunk ...)), one thunk per upstream check-within, built
# at suite-build time. The deliverable <cell-cwd>/output/solution.rkt (a `#lang racket` module;
# the #lang line is added if missing, and moved up if comments precede it) is instantiated as
# its own module with the target function exported, and each check runs in its own thread under
# a time limit. Scoring:
#   pass_rate = passed/total  (continuous partial credit; one crashing or endless check fails
#               only itself)
#   solved    = 1.0 iff every check passes
# The deliverable may print anything.
#
# The checks and a per-run random key reach the DRIVER on a stdin pipe, consumed before any
# delivered code runs; only a result line carrying the key counts, so printing a fake result or
# exiting early scores 0. (Not airtight: the function runs in the driver's process.)
#
# A bad deliverable (missing, a directory, not UTF-8, not compiling, crashing, too slow) scores 0
# under the same two test names. Exit code 3 with NO result means the setup is at fault (no
# Racket, answer key missing or broken): retried by the harness, never scored.

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

SOLUTION = "solution.rkt"
TIMEOUT_SEC = 180         # whole run; the per-check limit normally acts long before
CHECK_SEC = 10
MAX_OUTPUT = 50_000_000   # bytes of stdout or stderr; past it the run is killed

_FALLBACK_RACKET = os.path.join(
    os.environ.get("LOCALAPPDATA", ""), "Racket", "racket.exe")

DRIVER = r"""#lang racket/base
(define args (current-command-line-arguments))
(define fname (string->symbol (vector-ref args 0)))
(define check-seconds (string->number (vector-ref args 1)))
(define key (read-line))
(define tests-src (let loop ([acc '()])
  (define form (with-handlers ([void (lambda (e) 'broken)]) (read)))
  (if (eof-object? form) (reverse acc) (if (eq? form 'broken) 'broken (loop (cons form acc))))))
(define out (current-output-port))
(define (finish kind text)
  (parameterize ([current-output-port out])
    (printf "\n~a ~a ~a\n" key kind (regexp-replace* #rx"[\r\n]+" text " "))
    (flush-output))
  (exit 0))
(define (msg e) (if (exn? e) (exn-message e) (format "~s" e)))
(define make
  (with-handlers ([void (lambda (e) (finish "infra" (string-append "tests are broken: " (msg e))))])
    (define ns (make-base-namespace))
    (define p (parameterize ([current-namespace ns]) (for/last ([f (in-list tests-src)]) (eval f))))
    (if (procedure? p) p (error "not a procedure"))))
(current-command-line-arguments (vector))
(define real-exit (exit-handler))
(define candidate
  (with-handlers ([void (lambda (e) (finish (format "0/~a" (length (make #f))) (msg e)))])
    (dynamic-require (string->path "solution.rkt") '__candidate)))
(exit-handler real-exit)
(define first-fail #f)
(define pass
  (for/sum ([check (in-list (make candidate))] [i (in-naturals 1)])
    (define verdict "time limit")
    (define t (thread (lambda ()
      (set! verdict (with-handlers ([void msg]) (if (check) 'ok "wrong value"))))))
    (unless (sync/timeout check-seconds t) (kill-thread t))
    (unless (or (eq? verdict 'ok) first-fail) (set! first-fail (format "check ~a: ~a" i verdict)))
    (if (eq? verdict 'ok) 1 0)))
(finish (format "~a/~a" pass (length (make candidate))) (or first-fail "ok"))
"""


def infra(why):
    print("INFRA: " + why, file=sys.stderr)
    sys.exit(3)


def racket_exe():
    exe = os.environ.get("RACKET_EXE") or shutil.which("racket") or _FALLBACK_RACKET
    if not os.path.exists(exe) and not shutil.which(exe):
        infra("racket not found — install Racket (minimal is enough) or set RACKET_EXE")
    return exe


def as_module(text, fn):
    """The delivered source with its #lang line first (comments above it are legal Racket when
    the file is run directly, so they must not cost the solution) and the target exported."""
    m = re.search(r"^[ \t]*#lang[^\n]*", text, re.M)
    lang, body = (m.group(0).strip(), text[:m.start()] + text[m.end():]) if m else ("#lang racket", text)
    return "%s\n%s\n(provide (rename-out [%s __candidate]))\n" % (lang, body, fn)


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
        for name, text in (("driver.rkt", DRIVER), (SOLUTION, as_module(solution_text, fn))):
            with open(os.path.join(tmp, name), "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
        out, err, note = run_driver(
            [racket_exe(), "driver.rkt", fn, str(CHECK_SEC)],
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
        with open(os.path.join(fdir, "tests.rkt"), encoding="utf-8") as f:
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
