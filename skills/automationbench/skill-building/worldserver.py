#!/usr/bin/env python3
"""Simulated-workspace server for the ab-* suites.

A task's workspace (inboxes, sheets, CRM records...) has to survive across the agent's separate
shell calls, and its state plus the answer key must stay out of the agent's reach. So one local
daemon holds every cell's workspace in memory. provision.py starts it on demand.

  POST /new    {admin, domain, task}  -> {token}    fresh workspace
  POST /grade  {admin, token}         -> {score, results, calls}
  POST /t/<token>  {op: search|fetch, ...}          what the agent's ./api calls

`admin` comes from data/server.json, which agents cannot see (agents/isolated-claude.sh). Exits after IDLE_S unused.
Run with data/AutomationBench/.venv/bin/python.
"""
import json, os, secrets, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import bench  # noqa: E402
from automationbench.rubric import partial_credit  # noqa: E402
from automationbench.tools.api import fetch as F, search as S  # noqa: E402

IDLE_S = 6 * 3600
# The endpoint index is rebuilt from disk per search upstream; hold it in memory.
_schemas = S._load_schemas()
_index = S._ensure_index(_schemas)
S._load_schemas = lambda: _schemas
S._ensure_index = lambda _s: _index

TASKS = {t["task"]: t for d in bench.DOMAINS for t in bench.tasks(d)}
ADMIN = secrets.token_hex(16)
CELLS, LAST = {}, [time.time()]


def grade(st):
    with st["lock"]:
        score = partial_credit(st)
        res = [r for r in st["_assertion_results"] if not r["excluded"]]
        return {"score": score, "results": res, "calls": st["calls"]}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body):
        b = (body if isinstance(body, str) else json.dumps(body, default=str)).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self.reply(200, {"service": "ab-world"})

    def do_POST(self):
        LAST[0] = time.time()
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path in ("/new", "/grade"):
            if q.get("admin") != ADMIN:
                return self.reply(403, {"error": "forbidden"})
            if self.path == "/new":
                token = secrets.token_hex(12)
                CELLS[token] = {**bench.init(TASKS[q["task"]]), "lock": threading.Lock(), "calls": 0}
                return self.reply(200, {"token": token})
            st = CELLS.get(q["token"])
            return self.reply(200, grade(st)) if st else self.reply(404, {"error": "unknown workspace"})
        st = CELLS.get(self.path.removeprefix("/t/"))
        if not st:
            return self.reply(404, {"error": "unknown workspace"})
        try:
            if q["op"] == "search":
                out = S.api_search(q["query"], q.get("top_k", 5))
            else:
                with st["lock"]:
                    st["calls"] += 1
                    out = F.api_fetch(st["world"], q["method"], q["url"], q.get("params"), q.get("body"))
        except Exception as e:
            out = {"error": {"code": 500, "message": f"{type(e).__name__}: {e}"}}
        self.reply(200, out)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128


def main():
    srv = Server(("127.0.0.1", 0), Handler)
    tmp = bench.STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"port": srv.server_port, "admin": ADMIN, "pid": os.getpid()}, f)
    os.replace(tmp, bench.STATE)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    while time.time() - LAST[0] < IDLE_S:
        time.sleep(30)


if __name__ == "__main__":
    main()
