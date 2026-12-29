# -*- coding: utf-8 -*-
"""Resource-exhaustion engine (TestLimit vector semantics, natively).

Every run is a disposable child process (reslimit_child.py): committed
memory, handles, USER/GDI objects, threads and sprayed processes all die
with the child, so "stop" is always a process kill. Counts and totals
come from the child's BOOK stdout protocol.

The per-vector caps are WARNING thresholds, not hard blocks: params
beyond them are accepted after an explicit confirm (cap_exceeded ->
confirm=true), so the tool keeps its real giant-operation capability.
Only meaningless values (garbage ranges) are rejected outright.
"""
from __future__ import annotations

import ctypes
import json
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from moslab.core.dlock import _interpreter
from moslab.core.errors import MoslabError

CHILD_PATH = str(Path(__file__).with_name("reslimit_child.py"))

# hard caps: generous enough for stress demos, tight enough that a runaway
# can never take the box down in one step
MEM_MAX_MB = 4096        # commit/reserve/section/vlock totals
AWE_MAX_MB = 1024
LARGE_MAX_MB = 1024
HANDLES_MAX = 100000
USEROBJ_MAX = 10000
GDI_MAX = 10000
DESKHEAP_MAX = 200
THREADS_MAX = 5000
PROCS_MAX = 200
INTERVAL_MAX_S = 10.0
CHUNK_MAX_MB = 1024
STACK_MAX_KB = 16384

VECTORS: dict[str, dict[str, Any]] = {
    "commit_touch": {"cap_mb": MEM_MAX_MB, "admin": False},
    "commit_leak":  {"cap_mb": MEM_MAX_MB, "admin": False},
    "reserve":      {"cap_mb": MEM_MAX_MB, "admin": False},
    "section":      {"cap_mb": MEM_MAX_MB, "admin": False},
    "vlock":        {"cap_mb": MEM_MAX_MB, "admin": False},
    "awe":          {"cap_mb": AWE_MAX_MB, "admin": True},
    "largepages":   {"cap_mb": LARGE_MAX_MB, "admin": True},
    "wsmax":        {"cap_mb": 0, "admin": False},
    "handles":      {"cap": HANDLES_MAX, "admin": False},
    "userobj":      {"cap": USEROBJ_MAX, "admin": False},
    "deskheap":     {"cap": DESKHEAP_MAX, "admin": False},
    "gdi":          {"cap": GDI_MAX, "admin": False},
    "threads":      {"cap": THREADS_MAX, "admin": False},
    "procs":        {"cap": PROCS_MAX, "admin": False},
}

_runs_lock = threading.Lock()
_runs: dict[str, dict[str, Any]] = {}


def _memory_readout() -> dict[str, Any]:
    class MEX(ctypes.Structure):
        _fields_ = [("len", ctypes.c_uint), ("pct", ctypes.c_uint),
                    ("phys_tot", ctypes.c_size_t), ("phys_avail", ctypes.c_size_t),
                    ("page_tot", ctypes.c_size_t), ("page_avail", ctypes.c_size_t),
                    ("virt_tot", ctypes.c_size_t), ("virt_avail", ctypes.c_size_t),
                    ("virt_ext", ctypes.c_size_t)]

    k32 = ctypes.WinDLL("kernel32")
    mex = MEX(ctypes.sizeof(MEX))
    if not k32.GlobalMemoryStatusEx(ctypes.byref(mex)):
        return {}
    return {"commit_total": mex.page_tot, "commit_avail": mex.page_avail,
            "commit_pct": mex.pct, "phys_total": mex.phys_tot, "phys_avail": mex.phys_avail}


def _reader(run: dict[str, Any]) -> None:
    proc = run["proc"]
    try:
        for line in proc.stdout or ():
            line = line.strip()
            if not line.startswith(("BOOK ", "DONE ")):
                continue
            try:
                data = json.loads(line[5:])
            except ValueError:
                continue
            with _runs_lock:
                run["count"] = int(data.get("count", run["count"]))
                run["bytes"] = int(data.get("bytes", run["bytes"]))
                if data.get("error"):
                    run["error"] = str(data["error"])
                if line.startswith("DONE "):
                    run["done"] = True
    except Exception:
        pass
    finally:
        with _runs_lock:
            run["done"] = True


def _procs_reader(run: dict[str, Any]) -> None:
    children: list[subprocess.Popen] = run["_children"]
    while True:
        alive = sum(1 for pr in children if pr.poll() is None)
        with _runs_lock:
            run["count"] = alive
            if alive == 0:
                run["done"] = True
                break
        time.sleep(1.0)


def _validate(vector: str, params: dict[str, Any]) -> dict[str, Any]:
    """Reject only values that cannot be meaningful; stress caps are NOT
    enforced here (they surface as a warning + explicit confirm instead,
    so the tool keeps its real giant-operation capability)."""
    if vector not in VECTORS:
        raise MoslabError("bad_vector", f"unknown vector, expected one of {sorted(VECTORS)}",
                          {"vector": vector})
    p: dict[str, Any] = {}

    def _num(key: str, default: int, lo: int, hi: int) -> int:
        v = int(params.get(key, default) or default)
        if not lo <= v <= hi:
            raise MoslabError("bad_params", f"{key} out of range [{lo}, {hi}]", {key: v})
        return v

    p["interval"] = min(float(params.get("interval", 0) or 0), 60.0)
    if vector == "procs":
        p["count"] = _num("count", 10, 1, 1000000)
        return p
    if vector == "wsmax":
        return p
    if vector == "threads":
        p["count"] = _num("count", 100, 1, 1000000)
        p["size"] = _num("size", 64, 64, 1048576)     # stack reserve KB (<= 1 GB)
        return p
    if vector == "gdi":
        p["count"] = _num("count", 5000, 1, 1000000)
        p["size"] = _num("size", 0, 0, 65536)         # 0 = exhaustion mode
        return p
    if vector in ("handles", "userobj", "deskheap"):
        p["count"] = _num("count", 1000, 1, 1000000)
        return p
    # memory family
    p["count"] = _num("count", 10, 1, 1000000)
    p["chunk_mb"] = _num("chunk_mb", 1, 1, 65536)
    return p


def _warn_detail(vector: str, p: dict[str, Any]) -> dict[str, Any] | None:
    """Params beyond the demo cap are allowed but must be confirmed: returns
    the detail for the cap_exceeded error, or None when within cap."""
    meta = VECTORS.get(vector, {})
    if vector == "threads" and p.get("size", 0) > STACK_MAX_KB:
        return {"kind": "stack_kb", "value": p["size"], "cap": STACK_MAX_KB}
    count = p.get("count", 0)
    if meta.get("cap") and count > meta["cap"]:
        return {"kind": "count", "value": count, "cap": meta["cap"]}
    if meta.get("cap_mb"):
        total = count * p.get("chunk_mb", 1)
        if total > meta["cap_mb"]:
            return {"kind": "total_mb", "value": total, "cap": meta["cap_mb"]}
    return None


def _state(run: dict[str, Any]) -> dict[str, Any]:
    out = {k: run[k] for k in ("id", "vector", "params", "started",
                               "count", "bytes", "error", "done")}
    out["elapsed_s"] = round(time.time() - run["started"], 1)
    if run["vector"] == "procs":
        out["pid"] = None
        out["pids"] = run["pids"][:20]
        out["running"] = any(pr.poll() is None for pr in run["_children"])
        out["count"] = sum(1 for pr in run["_children"] if pr.poll() is None)
        out["done"] = not out["running"]
    else:
        out["pid"] = run["pid"]
        out["running"] = run["proc"] is not None and run["proc"].poll() is None
        out["done"] = run["done"] or not out["running"]
    return out


def start(vector: str, params: dict[str, Any], *, elevated: bool,
          confirm: bool = False) -> dict[str, Any]:
    meta = VECTORS.get(vector)
    if meta is None:
        raise MoslabError("bad_vector", f"unknown vector, expected one of {sorted(VECTORS)}",
                          {"vector": vector})
    if meta.get("admin") and not elevated:
        raise MoslabError("not_elevated", f"{vector} needs an elevated server")
    p = _validate(vector, params)
    warn = _warn_detail(vector, p)
    if warn and not confirm:
        raise MoslabError("cap_exceeded", "params exceed the demo cap, confirm to proceed",
                          {"vector": vector, **warn})
    rid = uuid.uuid4().hex[:12]
    spec = json.dumps({"vector": vector, **p})
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    run: dict[str, Any] = {"id": rid, "vector": vector, "params": p, "pid": None,
                           "proc": None, "started": time.time(), "count": 0, "bytes": 0,
                           "error": "", "done": False, "_children": [], "pids": []}
    try:
        if vector == "procs":
            for _ in range(p["count"]):
                run["_children"].append(subprocess.Popen(
                    [_interpreter(), "-X", "utf8", "-u", CHILD_PATH,
                     json.dumps({"vector": "idle"})],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags))
            run["pids"] = [pr.pid for pr in run["_children"]]
        else:
            run["proc"] = subprocess.Popen(
                [_interpreter(), "-X", "utf8", "-u", CHILD_PATH, spec],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding="utf-8", errors="replace", creationflags=flags)
            run["pid"] = run["proc"].pid
    except OSError as e:
        for pr in run["_children"]:
            pr.kill()
        raise MoslabError("spawn_failed", f"worker spawn failed: {e}") from e
    with _runs_lock:
        _runs[rid] = run
    if vector == "procs":
        threading.Thread(target=_procs_reader, args=(run,), daemon=True).start()
    else:
        threading.Thread(target=_reader, args=(run,), daemon=True).start()
    return _state(run)


def status(elevated: bool = False) -> dict[str, Any]:
    with _runs_lock:
        runs = list(_runs.values())
    items = [_state(r) for r in runs]
    # reap finished runs older than 10 minutes to keep the table tidy
    now = time.time()
    with _runs_lock:
        for rid, r in list(_runs.items()):
            if _state(r)["done"] and now - r["started"] > 600:
                _runs.pop(rid, None)
    return {"runs": items,
            "vectors": {k: {"cap_mb": v.get("cap_mb"), "cap": v.get("cap"), "admin": v["admin"],
                            "stack_kb": STACK_MAX_KB if k == "threads" else None}
                        for k, v in VECTORS.items()},
            "memory": _memory_readout(), "elevated": elevated}


def stop(run_id: str) -> dict[str, Any]:
    with _runs_lock:
        run = _runs.get(run_id)
    if not run:
        raise MoslabError("bad_run", "no such run", {"id": run_id})
    targets = run["_children"] if run["vector"] == "procs" else [run["proc"]]
    for pr in targets:
        if pr and pr.poll() is None:
            pr.kill()
    return {"id": run_id, "stopped": True}


def stop_all() -> dict[str, Any]:
    with _runs_lock:
        runs = list(_runs.values())
    for run in runs:
        targets = run["_children"] if run["vector"] == "procs" else [run["proc"]]
        for pr in targets:
            try:
                if pr and pr.poll() is None:
                    pr.kill()
            except OSError:
                pass
    return {"stopped": len(runs)}
