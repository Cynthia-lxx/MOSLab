"""Deadlock lab core (MOS 6.1-6.4.2, live): scene child sessions, WCT wait
chain traversal, and the 6.4.2 detection algorithm running on real collected
data.

Architecture (plan-dl, user-approved):
- Scene carrier = an independent subprocess (moslab.core.dlock_child). A
  deadlocked thread cannot be terminated in place; a killable child process is
  the only clean recovery path, and the main process never blocks on it.
- Detection runs on two tracks: WCT (official wait chain, primary; works for
  mutex/CS/semaphore chains) + the child's own hold/wait bookkeeping
  (side-channel that also covers comm/SRW scenes where WCT is blind).
- 6.4.2 detection algorithm consumes the real allocation/request matrix
  derived from the bookkeeping table.
- Compute discipline: WCT walks and observations run only on explicit
  requests; the child sleeps between bookkeeping beats (deadlocked threads are
  blocked, zero CPU).
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import subprocess
import sys
import threading
import time

from moslab.core.errors import MoslabError
from moslab.core import procs

CHILD_PATH = str(__import__("pathlib").Path(__file__).with_name("dlock_child.py"))

READY_TIMEOUT = 8.0
LOG_TAIL = 20

# ---- WCT bindings (validated in .codebuddy/tmp/spike_wct3/4) ----------------
_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_adv = ctypes.WinDLL("advapi32", use_last_error=True)
_THREAD_QUERY_INFORMATION = 0x0040
_MAX_NODES = 16
_BUF_BYTES = 65536

_adv.OpenThreadWaitChainSession.restype = ctypes.c_void_p
_adv.OpenThreadWaitChainSession.argtypes = (wt.DWORD, ctypes.c_void_p)
_adv.CloseThreadWaitChainSession.argtypes = (ctypes.c_void_p,)
_adv.GetThreadWaitChain.restype = wt.BOOL
_adv.GetThreadWaitChain.argtypes = (
    ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, wt.DWORD,
    ctypes.POINTER(wt.DWORD), ctypes.c_void_p, ctypes.POINTER(wt.DWORD),
    ctypes.POINTER(wt.DWORD), ctypes.c_void_p)
_k32.OpenThread.restype = ctypes.c_void_p
_k32.OpenThread.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)

# WCT node types, anchored empirically in spikes + live runs (mutex nodes
# report 3, thread nodes report 8 — do not trust enum guesses beyond these)
WCT_TYPE_NAMES = {3: "Mutex", 8: "Thread"}
# WCT node statuses, same anchoring: a blocked thread reports 3
WCT_STATUS_NAMES = {3: "Waiting"}
_NODE_STRIDE = 280          # real sizeof(WCT_NODE_INFO) on Win11 (spike 4)
_NODE_TID_OFF = 12          # thread nodes carry their TID here
_NODE_NAME_OFF = 66         # non-thread nodes carry a wide-char object name here


class DlockError(MoslabError):
    def __init__(self, message: str, detail: dict | None = None) -> None:
        super().__init__("dlock_error", message, detail)


class _Session:
    """One active scene child (at most one at a time; a new spawn replaces it)."""

    def __init__(self) -> None:
        self.proc = None
        self.pid = 0
        self.tids: list[int] = []
        self.scene = ""
        self.order = ""
        self.delay_ms = 0
        self.extra = {}
        self.started = 0.0
        self.book: dict = {}
        self.log_tail: list[str] = []
        self._reader: threading.Thread | None = None
        self._ready = threading.Event()
        self._hs_pid = 0
        self._lock = threading.Lock()


_session = _Session()


def _interpreter() -> str:
    """Scene child interpreter. The venv python is a launcher shim that
    re-execs a grandchild process and that extra hop proved flaky at pipe
    handle inheritance (READY lines intermittently lost) — spawn the base
    interpreter directly so the scene child is a single process whose stdout
    lands straight in our pipe."""
    if sys.prefix != sys.base_prefix:
        base = os.path.join(sys.base_prefix, "python.exe")
        if os.path.isfile(base):
            return base
    return sys.executable


def spawn(scene: str, order: str = "reverse", delay_ms: int = 300,
          extra: dict | None = None) -> dict:
    """Spawn the scene child and complete the READY handshake (explicit,
    manual trigger; bounded wait). Replaces any running session.

    A child that exits instantly (loader-level spawn denial, exit code 5
    observed under sandboxed parents) is failed fast and retried instead of
    burning the full READY timeout."""
    if scene not in ("mutex", "comm", "srw", "strategy", "rw"):
        raise DlockError("unknown scene", {"scene": scene})
    kill()
    _session.scene, _session.order, _session.delay_ms = scene, order, delay_ms

    payload = {"scene": scene, "order": order, "delay_ms": delay_ms}
    payload.update(extra or {})
    cfg = json.dumps(payload)
    last_tail: list[str] = []
    for attempt in range(3):
        r = _spawn_once(cfg, extra)
        if r is not None:
            return r
        last_tail = list(_session.log_tail)
        kill()
    raise DlockError("scene child failed to start", {"attempts": 3, "tail": last_tail[-5:]})


def _spawn_once(cfg: str, extra: dict | None = None) -> dict | None:
    """One spawn attempt. Returns the session state on READY, None if the
    child died before the handshake."""
    s = _session
    s.extra = dict(extra or {})
    s.book, s.log_tail, s.tids = {}, [], []
    s._ready.clear()
    s.started = time.time()
    s.proc = subprocess.Popen(
        [_interpreter(), "-X", "utf8", "-u", CHILD_PATH, cfg],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding="utf-8", errors="replace")
    s.pid = s.proc.pid
    child = s.proc
    s._reader = threading.Thread(target=_reader_loop, args=(s,), daemon=True)
    s._reader.start()

    deadline = time.time() + READY_TIMEOUT
    while time.time() < deadline:
        if s._ready.wait(0.5):
            _resolve_pid()
            return _state()
        if child.poll() is not None:
            return None
    return None


def _resolve_pid() -> None:
    """Adopt the handshake pid (the child reports its own pid: in the
    send-first order variant its worker threads may already be finished, so
    tid ownership is not a reliable identity probe). Trust is verified against
    the system snapshot. The venv interpreter is a launcher that re-execs a
    grandchild, so the launcher pid differs from the scene pid — both stay
    tracked for tree kill in kill()."""
    s = _session
    hs = getattr(s, "_hs_pid", 0)
    if any(it["pid"] == hs for it in procs._snapshot_raw()):
        s.pid = hs
        return
    raise DlockError("handshake pid not in the system snapshot", {"pid": hs})


def _reader_loop(s: _Session) -> None:
    for line in s.proc.stdout:      # blocks in a daemon thread only
        line = line.rstrip("\n")
        if line.startswith("READY"):
            try:
                parts = line.split()
                if len(parts) == 4:
                    s._hs_pid = int(parts[1])
                    s.tids = [int(parts[2]), int(parts[3])]
            except ValueError:
                pass
            s._ready.set()
        elif line.startswith("BOOK"):
            try:
                s.book = json.loads(line[5:])
            except ValueError:
                pass
        else:
            with s._lock:
                s.log_tail.append(line)
                del s.log_tail[:-LOG_TAIL]


def kill() -> dict:
    """The only clean recovery path: terminate the scene child and verify it
    is really gone from the system snapshot before declaring recovery."""
    s = _session
    if not s.proc:
        return {"active": False}
    pid, launcher_pid, proc = s.pid, s.proc.pid, s.proc
    _terminate(pid)          # real scene carrier (the launcher grandchild shape)
    try:
        proc.kill()          # launcher itself
        proc.wait(5)
    except Exception:
        pass
    for _ in range(10):      # bounded verification: gone from the system snapshot
        if all(it["pid"] != pid for it in procs.snapshot()["items"]):
            _reset()
            return {"active": False, "pid": pid,
                    "verified_gone": True, "launcher_pid": launcher_pid}
        time.sleep(0.3)
    _reset()
    return {"active": False, "pid": pid, "verified_gone": False,
            "launcher_pid": launcher_pid}


def _terminate(pid: int) -> None:
    """TerminateProcess on the real scene pid (proc.kill only reaches the
    launcher). Bounded, own-process-only targets."""
    if not pid:
        return
    PROCESS_TERMINATE = 0x0001
    h = _k32.OpenProcess(PROCESS_TERMINATE, False, pid)
    if h:
        _k32.TerminateProcess(h, 1)
        _k32.CloseHandle(h)


def _reset() -> None:
    s = _session
    s.proc, s.pid, s.tids, s.book = None, 0, [], {}
    s.scene, s.order, s._hs_pid = "", "", 0
    s.log_tail = []


def state() -> dict:
    return _state()


def _state() -> dict:
    s = _session
    alive = bool(s.proc) and s.proc.poll() is None
    return {
        "active": alive,
        "pid": s.pid,
        "tids": s.tids,
        "scene": s.scene,
        "order": s.order,
        "delay_ms": s.delay_ms,
        "extra": dict(s.extra),
        "elapsed": round(time.time() - s.started, 3) if alive else None,
        "log_tail": list(s.log_tail[-5:]),
    }


def observation() -> dict:
    """Thread-state observation of the scene child (explicit request tier).
    Ostrich evidence: the heartbeat counter keeps incrementing while threads
    are deadlocked — the host survives, nothing detects or recovers it."""
    s = _session
    if not (s.proc and s.proc.poll() is None):
        return {"active": False, "state": _state()}
    d = procs.threads(s.pid)
    rows = [t for t in d["threads"] if t["tid"] in s.tids]
    by_tid = {t["tid"]: t for t in rows}
    threads = []
    for i, tid in enumerate(s.tids):
        t = by_tid.get(tid)
        threads.append({
            "tid": tid,
            "tag": f"t{i + 1}",
            "state": t["state"] if t else None,
            "waitReason": t["waitReason"] if t else None,
            "blocked": bool(t and t["state"] == 5),
            "waitTime": t["waitTime"] if t else None,
            "contextSwitches": t["contextSwitches"] if t else None,
            # CPU time for the livelock contrast (livelock burns CPU while
            # deadlocked threads stay blocked; the frontend diffs two reads)
            "cpuTime": round((t["kernelTime"] + t["userTime"]), 3) if t else None,
        })
    return {
        "active": True,
        "state": _state(),
        "threads": threads,
        "book": s.book,
        "hostAlive": True,
    }


def wct(tid: int | None = None) -> dict:
    """Official wait-chain traversal on a scene thread (primary detection
    track). Explicit request only."""
    s = _session
    if not (s.proc and s.proc.poll() is None):
        raise DlockError("no active scene child")
    tid = tid or (s.tids[0] if s.tids else 0)
    if not tid:
        raise DlockError("no thread to walk")
    sess = _adv.OpenThreadWaitChainSession(0, None)
    if not sess:
        raise DlockError("OpenThreadWaitChainSession failed")
    try:
        return _walk_thread(sess, tid)
    finally:
        _adv.CloseThreadWaitChainSession(sess)


def _walk_thread(sess, tid: int) -> dict:
    """One WCT walk on an open session (shared by the scene walk and the
    cross-process patrol)."""
    h = _k32.OpenThread(_THREAD_QUERY_INFORMATION, False, tid)
    if not h:
        raise DlockError("thread open denied", {"tid": tid, "err": ctypes.get_last_error()})
    try:
        count = wt.DWORD(_MAX_NODES)
        buf = (ctypes.c_ubyte * _BUF_BYTES)()
        cycle = wt.DWORD(0)
        obj_count = wt.DWORD(0)
        ok = _adv.GetThreadWaitChain(sess, None, 0, tid, ctypes.byref(count),
                                     buf, ctypes.byref(cycle),
                                     ctypes.byref(obj_count), None)
        if not ok:
            raise DlockError("GetThreadWaitChain failed",
                             {"err": ctypes.get_last_error(), "tid": tid})
        nodes = _parse_nodes(bytes(bytearray(buf)), count.value)
        return {
            "tid": tid,
            "count": count.value,
            "cycle": cycle.value,
            "deadlock": cycle.value > 0,
            "nodes": nodes,
            "raw_count": obj_count.value,
        }
    finally:
        _k32.CloseHandle(h)


INSPECT_THREAD_CAP = 64

# Patrol differential: a rolling per-pid window of chain signatures. Every
# inspect_process() call records exactly one snapshot (explicit-request tier
# only); threads whose chain stays identical across consecutive runs are
# persistent blockers (deadlock suspects) as opposed to transient waiters.
TIMELINE_RUNS = 8
_TIMELINE_PIDS = 16
_timeline: dict[int, list[dict]] = {}


def _chain_sig(c: dict) -> str:
    """Stable per-thread chain signature (node sequence with names/tids)."""
    return ">".join(
        f"T{n['tid']}" if n.get("typeName") == "Thread"
        else f"O:{n.get('typeName')}:{n.get('name') or ''}"
        for n in c.get("nodes") or [])


def _timeline_record(pid: int, chains: list[dict]) -> None:
    run = {c["tid"]: {"sig": _chain_sig(c), "cycle": c["cycle"]} for c in chains}
    win = _timeline.setdefault(pid, [])
    win.append(run)
    if len(win) > TIMELINE_RUNS:
        win.pop(0)
    while len(_timeline) > _TIMELINE_PIDS:
        _timeline.pop(next(iter(_timeline)))


def _timeline_analysis(win: list[dict]) -> dict:
    runs = len(win)
    if runs < 2:
        return {"runs": runs, "tids": [], "stable": False}
    tids = set.intersection(*(set(r) for r in win))
    out = []
    for tid in sorted(tids):
        sigs = [r[tid]["sig"] for r in win]
        cycles = [r[tid]["cycle"] for r in win]
        persist = 1
        for i in range(runs - 2, -1, -1):
            if sigs[i] == sigs[i + 1]:
                persist += 1
            else:
                break
        out.append({"tid": tid, "persist": persist,
                    "stable": len(set(sigs)) == 1,
                    "deadlock": any(c > 0 for c in cycles)})
    out.sort(key=lambda t: (-t["persist"], t["tid"]))
    return {"runs": runs, "tids": out,
            "stable": bool(out) and all(t["stable"] for t in out)}


def inspect_process(pid: int, limit: int = 16) -> dict:
    """Cross-process wait-chain patrol (plan-dl batch 4): walk the WCT chain
    of every walkable thread of a real system process. Explicit request tier,
    thread count capped (compute discipline); restricted threads (access
    denied on OpenThread / walk) are reported honestly instead of hidden —
    a normal observation for system processes. Each call records one snapshot
    into the per-pid differential window (see _timeline_record)."""
    pid = int(pid)
    if pid <= 0:
        raise DlockError("invalid pid", {"pid": pid})
    item = next((it for it in procs._snapshot_raw() if it["pid"] == pid), None)
    if item is None:
        _timeline.pop(pid, None)   # target gone: drop its stale window
        raise DlockError("process not in the system snapshot", {"pid": pid})
    name = item.get("name") or ""
    try:
        all_tids = [t["tid"] for t in procs.threads(pid)["threads"]]
    except Exception as exc:
        raise DlockError("thread enumeration failed (restricted process)",
                         {"pid": pid, "err": str(exc)})
    limit = max(1, min(int(limit or 16), INSPECT_THREAD_CAP))
    walked = all_tids[:limit]

    sess = _adv.OpenThreadWaitChainSession(0, None)
    if not sess:
        raise DlockError("OpenThreadWaitChainSession failed")
    chains, restricted = [], []
    try:
        for tid in walked:
            try:
                chains.append(_walk_thread(sess, tid))
            except DlockError as exc:
                restricted.append({"tid": tid, "err": exc.message,
                                   "detail": exc.detail})
    finally:
        _adv.CloseThreadWaitChainSession(sess)
    deadlocked = [c["tid"] for c in chains if c["deadlock"]]
    _timeline_record(pid, chains)
    return {
        "pid": pid,
        "name": name,
        "totalThreads": len(all_tids),
        "truncated": len(all_tids) > len(walked),
        "limit": limit,
        "chains": chains,
        "restricted": restricted,
        "deadlock": bool(deadlocked),
        "deadlockTids": deadlocked,
        "timeline": _timeline_analysis(_timeline.get(pid, [])),
    }


def _parse_nodes(raw: bytes, count: int) -> list[dict]:
    """Parse WCT_NODE_INFO nodes at the spike-anchored 280-byte stride.
    Field semantics verified empirically (spike_wct4): type@0, status@4,
    TID@12 (thread nodes), wide-char name@66 (object nodes)."""
    nodes = []
    for i in range(min(count, _MAX_NODES)):
        base = i * _NODE_STRIDE
        node = raw[base:base + _NODE_STRIDE]
        if len(node) < _NODE_STRIDE:
            break
        otype = int.from_bytes(node[0:4], "little")
        ostatus = int.from_bytes(node[4:8], "little")
        item = {
            "index": i,
            "type": otype,
            "typeName": WCT_TYPE_NAMES.get(otype, str(otype)),
            "status": ostatus,
            "statusName": WCT_STATUS_NAMES.get(ostatus, str(ostatus)),
        }
        if otype == 8:  # thread node
            item["tid"] = int.from_bytes(node[_NODE_TID_OFF:_NODE_TID_OFF + 4], "little")
        else:
            name = node[_NODE_NAME_OFF:_NODE_NAME_OFF + 128].decode("utf-16-le", "ignore")
            # recent Windows builds return the object name with the root
            # prefix ("\MOSLAB-DL-A"); normalize it away for display/matching
            item["name"] = name.split("\x00")[0].lstrip("\\") or ""
        nodes.append(item)
    return nodes


def detect() -> dict:
    """6.4.2 detection algorithm over the real collected allocation/request
    matrix (bookkeeping track). Each lock is a single-instance resource type;
    avail counts only currently-free instances. Returns the algorithm's
    step trace plus the deadlocked set (6.4.1 single-resource form reduces
    to the same result when every type has one instance)."""
    s = _session
    if not s.book:
        raise DlockError("no bookkeeping data yet", {"hint": "spawn a scene first"})
    hold = s.book.get("hold", {})
    wait = s.book.get("wait", {})
    objs = sorted({o for lst in hold.values() for o in lst} | set(wait.values()))
    tids = sorted(set(hold) | set(wait))
    idx = {o: i for i, o in enumerate(objs)}
    avail = [1] * len(objs)
    alloc = {t: [0] * len(objs) for t in tids}
    req = {t: [0] * len(objs) for t in tids}
    for t, lst in hold.items():
        for o in lst:
            alloc[t][idx[o]] = 1
            avail[idx[o]] = 0
    for t, o in wait.items():
        if o in idx:
            req[t][idx[o]] = 1

    steps, work = [], list(avail)
    finish = {t: False for t in tids}
    while True:
        picked = None
        for t in tids:
            if not finish[t] and all(req[t][j] <= work[j] for j in range(len(objs))):
                picked = t
                break
        if picked is None:
            break
        finish[picked] = True
        for j in range(len(objs)):
            work[j] += alloc[picked][j]
        steps.append({"tid": picked, "work": list(work)})
    deadlocked = [t for t in tids if not finish[t]]

    # Message-wait track (6.7.2): a rendezvous deadlock is not a resource
    # cycle — the resource matrix model cannot represent it. The child's
    # sender map closes the who-should-send graph instead.
    senders = s.book.get("senders", {})
    edges = {t: senders[o] for t, o in wait.items() if o in senders}
    msg_nodes: list[str] = []
    for start in edges:
        seen, cur, chain = set(), start, [start]
        while True:
            nxt = edges.get(cur)
            if not nxt:
                break
            if nxt in seen:
                msg_nodes = chain[chain.index(nxt):]
                break
            seen.add(nxt)
            cur = nxt
            chain.append(cur)
    all_deadlocked = sorted(set(deadlocked) | set(msg_nodes))
    return {
        "objects": objs,
        "alloc": alloc,
        "req": req,
        "avail": avail,
        "steps": steps,
        "deadlocked": all_deadlocked,
        "deadlock": bool(all_deadlocked),
        "resourceDeadlocked": deadlocked,
        "messageEdges": edges,
        "messageCycle": bool(msg_nodes),
    }
