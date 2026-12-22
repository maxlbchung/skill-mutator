"""Loads the pinned AutomationBench checkout (data/AutomationBench). Needs its .venv python."""
import copy, importlib, json, os, pkgutil, sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
REPO = os.path.join(DATA, "AutomationBench")
STATE = os.path.join(DATA, "server.json")
DOMAINS = ["sales", "marketing", "operations", "support", "finance", "hr"]
sys.path.insert(0, REPO)

import automationbench  # noqa: E402

# Assertion handlers and API routes register on import.
for _m in pkgutil.walk_packages(automationbench.__path__, "automationbench."):
    if ".scripts" not in _m.name:
        importlib.import_module(_m.name)

from automationbench.runner import compute_allowed_services, strip_none_values  # noqa: E402
from automationbench.schema.world import WorldState  # noqa: E402


def tasks(domain):
    mod = importlib.import_module(f"automationbench.domains.{domain}.tasks")
    fns = [getattr(mod, n) for n in vars(mod) if n.startswith("get_") and n.endswith("_task")]
    return sorted((f() for f in fns), key=lambda t: t["task"])


def init(task):
    """Fresh grading state, set up the way the upstream runner does it."""
    info = task["info"]
    info = json.loads(info) if isinstance(info, str) else copy.deepcopy(info)
    start = strip_none_values(info["initial_state"])
    info["assertions"] = [strip_none_values(a) for a in info["assertions"]]
    world = WorldState(**copy.deepcopy(start))
    world.meta.allowed_services = compute_allowed_services(start, info["assertions"], info.get("zapier_tools", []))
    return {"info": info, "world": world, "initial_state": copy.deepcopy(start)}
