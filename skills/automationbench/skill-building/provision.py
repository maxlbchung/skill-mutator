#!/usr/bin/env python3
"""provision.py <task-id> <cell-dir>: open a fresh workspace and drop its ./api client in the cell."""
import json, os, subprocess, sys, time, urllib.request

SB = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "skill-building"))
STATE = os.path.join(SB, "data", "server.json")
PY = os.path.join(SB, "data", "AutomationBench", ".venv", "bin", "python")
OPEN = urllib.request.build_opener(urllib.request.ProxyHandler({})).open

CLI = '''#!/usr/bin/env python3
"""usage: ./api search "keywords" [top_k]
       ./api fetch METHOD URL [--params JSON] [--body JSON]"""
import sys, json, argparse, urllib.request
a = sys.argv[1:]
if len(a) < 2 or a[0] not in ("search", "fetch"): sys.exit(__doc__)
if a[0] == "search": q = {"op": "search", "query": a[1], "top_k": int(a[2]) if len(a) > 2 else 5}
else:
    p = argparse.ArgumentParser(); p.add_argument("method"); p.add_argument("url"); p.add_argument("--params"); p.add_argument("--body")
    q = dict(vars(p.parse_args(a[1:])), op="fetch")
o = urllib.request.build_opener(urllib.request.ProxyHandler({}))
print(o.open(urllib.request.Request("@URL@", json.dumps(q).encode())).read().decode())
'''


def post(port, path, body):
    r = OPEN(urllib.request.Request(f"http://127.0.0.1:{port}{path}", json.dumps(body).encode()), timeout=60)
    return json.loads(r.read())


def alive():
    try:
        with open(STATE) as f:
            s = json.load(f)
        OPEN(f"http://127.0.0.1:{s['port']}/", timeout=5).read()
        return s
    except (OSError, ValueError, KeyError):
        return None


def server():
    s = alive()
    if s:
        return s
    if os.path.exists(STATE):
        os.remove(STATE)
    with open(os.path.join(SB, "data", "server.log"), "a") as log:
        p = subprocess.Popen([PY, os.path.join(SB, "worldserver.py")], stdin=subprocess.DEVNULL,
                             stdout=log, stderr=log, start_new_session=True, cwd=SB)
    for _ in range(240):
        time.sleep(0.5)
        s = alive()
        if s:
            return s
        if p.poll() is not None:
            break
    sys.exit("workspace server did not start - see skill-building/data/server.log")


def main():
    tid, cell = sys.argv[1:3]
    with open(os.path.join("fixtures", tid, "ref.json")) as f:
        ref = json.load(f)
    s = server()
    token = post(s["port"], "/new", {"admin": s["admin"], "task": ref["task"]})["token"]
    path = os.path.join(cell, "api")
    with open(path, "w") as f:
        f.write(CLI.replace("@URL@", f"http://127.0.0.1:{s['port']}/t/{token}"))
    os.chmod(path, 0o755)
    # Grading reads the token from here, not from the cell, which the agent can edit.
    d = os.path.join(SB, "data", "tokens")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, key(cell)), "w") as f:
        json.dump({"port": s["port"], "token": token, "task": ref["task"]}, f)


def key(cell):
    import hashlib
    return hashlib.sha256(os.path.realpath(cell).encode()).hexdigest()[:24] + ".json"


if __name__ == "__main__":
    main()
