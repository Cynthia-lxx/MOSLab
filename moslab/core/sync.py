# -*- coding: utf-8 -*-
"""Sync objects section (MOS 2.3) core layer: workbench + system enumeration + single-handle inspection.

Three-tier structure, isomorphic to the processes section:
- Workbench (fast tier, auto-loaded): named sync objects created inside the
  service process (mutex/semaphore/auto·manual-reset events), manipulable
  live (acquire/release/set/reset/wait) with kernel state read back via
  NtQuery* — side effects are confined to this process, never touching user
  processes.
- System enumeration (deep scan, manual trigger + cache): full-system
  handle-table scan via SystemExtendedHandleInformation(64) (measured
  ~30ms / 170k handles); type indexes are resolved dynamically by
  duplicating sample handles + NtQueryObject(ObjectTypeInformation) (type
  indexes are randomized across systems/reboots, never hard-coded),
  filtering sync-object types aggregated per process.
- Single-handle inspection (deep tier, called on click): duplicate the
  target handle into this process, then NtQueryObject(ObjectNameInformation)
  for the object name (with a timeout thread to prevent hangs — learned
  from past hangs on File/Key/ALPC types) + type-specific NtQuery* state.

Safety boundary: remote processes are only opened with PROCESS_DUP_HANDLE
(duplicating handles only), no VM_READ, no writes to any target state;
workbench operations only act on objects created by this process.
"""
from __future__ import annotations

import ctypes
import os
import threading
import time
from ctypes import wintypes as wt

from moslab.core.errors import NtStatusError, NotFoundError

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_nt = ctypes.WinDLL("ntdll")

# ---- prototype declarations (64-bit-safe handles, procs.py pattern) ----
_k32.CreateMutexW.argtypes = (wt.LPCVOID, wt.BOOL, wt.LPCWSTR)
_k32.CreateMutexW.restype = wt.HANDLE
_k32.CreateSemaphoreW.argtypes = (wt.LPCVOID, ctypes.c_long, ctypes.c_long, wt.LPCWSTR)
_k32.CreateSemaphoreW.restype = wt.HANDLE
_k32.CreateEventW.argtypes = (wt.LPCVOID, wt.BOOL, wt.BOOL, wt.LPCWSTR)
_k32.CreateEventW.restype = wt.HANDLE
_k32.CreateWaitableTimerW.argtypes = (wt.LPCVOID, wt.BOOL, wt.LPCWSTR)
_k32.CreateWaitableTimerW.restype = wt.HANDLE
_k32.WaitForSingleObject.argtypes = (wt.HANDLE, wt.DWORD)
_k32.WaitForSingleObject.restype = wt.DWORD
_k32.ReleaseMutex.argtypes = (wt.HANDLE,)
_k32.ReleaseMutex.restype = wt.BOOL
_k32.ReleaseSemaphore.argtypes = (wt.HANDLE, ctypes.c_long, ctypes.POINTER(ctypes.c_long))
_k32.ReleaseSemaphore.restype = wt.BOOL
_k32.SetEvent.argtypes = (wt.HANDLE,)
_k32.SetEvent.restype = wt.BOOL
_k32.ResetEvent.argtypes = (wt.HANDLE,)
_k32.ResetEvent.restype = wt.BOOL
_k32.CloseHandle.argtypes = (wt.HANDLE,)
_k32.CloseHandle.restype = wt.BOOL
_k32.OpenProcess.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
_k32.OpenProcess.restype = wt.HANDLE
_k32.DuplicateHandle.argtypes = (wt.HANDLE, wt.HANDLE, wt.HANDLE,
                                 ctypes.POINTER(wt.HANDLE), wt.DWORD, wt.BOOL, wt.DWORD)
_k32.DuplicateHandle.restype = wt.BOOL
_k32.GetCurrentProcess.argtypes = ()
_k32.GetCurrentProcess.restype = wt.HANDLE

_nt.NtQueryMutant.argtypes = (wt.HANDLE, ctypes.c_ulong, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
_nt.NtQueryMutant.restype = ctypes.c_long
_nt.NtQuerySemaphore.argtypes = _nt.NtQueryMutant.argtypes
_nt.NtQuerySemaphore.restype = ctypes.c_long
_nt.NtQueryEvent.argtypes = _nt.NtQueryMutant.argtypes
_nt.NtQueryEvent.restype = ctypes.c_long
_nt.NtQueryTimer.argtypes = _nt.NtQueryMutant.argtypes
_nt.NtQueryTimer.restype = ctypes.c_long
_nt.NtQueryObject.argtypes = (wt.HANDLE, ctypes.c_ulong, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
_nt.NtQueryObject.restype = ctypes.c_long
_nt.NtQuerySystemInformation.argtypes = (ctypes.c_ulong, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
_nt.NtQuerySystemInformation.restype = ctypes.c_long

PROCESS_DUP_HANDLE = 0x0040
DUPLICATE_SAME_ACCESS = 2
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x102
_OBJECT_TYPE_INFORMATION = 2
_OBJECT_NAME_INFORMATION = 1

SYNCHRONIZE = 0x00100000
_ACCESS_NAMES = [
    (0x00010000, "DELETE"),
    (0x00020000, "READ_CONTROL"),
    (0x00040000, "WRITE_DAC"),
    (0x00080000, "WRITE_OWNER"),
    (0x00000001, "MUTANT_MODIFY_STATE"),
    (0x00000002, "EVENT_MODIFY_STATE"),
    (0x00000002, "SEMAPHORE_MODIFY_STATE"),
    (0x00000002, "TIMER_MODIFY_STATE"),
]


# ================= Workbench (fast tier) =================

class _MUTANT_BASIC(ctypes.Structure):
    # Measured layout (Win11 24H2, must be exactly 8 bytes): LONG CurrentCount @0
    # (not held=1, decremented per acquire: 0=this thread holds 1 level,
    # negative=recursion depth), BOOLEAN OwnedByCaller @4, BOOLEAN Abandoned @5
    _fields_ = [("CurrentCount", ctypes.c_long),
                ("OwnedByCaller", wt.BYTE), ("Abandoned", wt.BYTE)]


class _SEMAPHORE_BASIC(ctypes.Structure):
    _fields_ = [("CurrentCount", ctypes.c_long), ("MaximumCount", ctypes.c_long)]


class _EVENT_BASIC(ctypes.Structure):
    _fields_ = [("Type", ctypes.c_long), ("State", ctypes.c_long)]   # Type: 0=Notification(manual), 1=Synchronization(auto)


class _TIMER_BASIC(ctypes.Structure):
    _fields_ = [("RemainingTime", ctypes.c_longlong), ("State", ctypes.c_long)]


# key → (kind, factory). Named objects: repeat calls return the existing handle (workbench state persists across requests).
_LAB_DEFS = {
    "mutex": ("Mutant", lambda: _k32.CreateMutexW(None, False, "Local\\MOSLabLabMutex")),
    "semaphore": ("Semaphore", lambda: _k32.CreateSemaphoreW(None, 2, 5, "Local\\MOSLabLabSemaphore")),
    "event-auto": ("Event", lambda: _k32.CreateEventW(None, False, False, "Local\\MOSLabLabEventAuto")),
    "event-manual": ("Event", lambda: _k32.CreateEventW(None, True, True, "Local\\MOSLabLabEventManual")),
}
_LAB_HANDLES: dict[str, int] = {}

_LAB_DESCS = {
    "mutex": "互斥体 Local\\MOSLabLabMutex，同一时刻至多一个持有者",
    "semaphore": "信号量 Local\\MOSLabLabSemaphore，计数 [0,5]，初始 2",
    "event-auto": "自动重置事件 Local\\MOSLabLabEventAuto，唤醒单个等待者后自动复位",
    "event-manual": "手动重置事件 Local\\MOSLabLabEventManual，保持 signaled 直至手动复位",
}


def _lab_handle(key: str) -> int:
    h = _LAB_HANDLES.get(key)
    if h:
        return h
    kind, factory = _LAB_DEFS[key]
    h = factory()
    if not h:
        raise NtStatusError(0, "Create*", f"Lab object creation failed ({key})")
    _LAB_HANDLES[key] = h
    return h


def _query_state(kind: str, h: int) -> dict:
    """Type-specific kernel state (NtQuery*, microsecond-grade)."""
    if kind == "Mutant":
        s = _MUTANT_BASIC()
        st = _nt.NtQueryMutant(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryMutant", "Mutant state query failed")
        return {"available": s.CurrentCount, "ownedByCaller": bool(s.OwnedByCaller),
                "abandoned": bool(s.Abandoned)}
    if kind == "Semaphore":
        s = _SEMAPHORE_BASIC()
        st = _nt.NtQuerySemaphore(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQuerySemaphore", "Semaphore state query failed")
        return {"current": s.CurrentCount, "maximum": s.MaximumCount}
    if kind == "Event":
        s = _EVENT_BASIC()
        st = _nt.NtQueryEvent(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryEvent", "Event state query failed")
        return {"type": "manual" if s.Type == 0 else "auto", "signaled": bool(s.State)}
    if kind == "Timer":
        s = _TIMER_BASIC()
        st = _nt.NtQueryTimer(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryTimer", "Timer state query failed")
        return {"signaled": bool(s.State),
                "remainingMs": max(0.0, s.RemainingTime / -10000.0) if s.RemainingTime < 0 else 0.0}
    return {}


def _wait0(h: int) -> bool:
    return _k32.WaitForSingleObject(h, 0) == WAIT_OBJECT_0


def lab_state() -> dict:
    """Fast tier: state of all workbench objects (milliseconds, may auto-load)."""
    items = []
    for key in _LAB_DEFS:
        kind = _LAB_DEFS[key][0]
        h = _lab_handle(key)
        items.append({
            "key": key, "kind": kind, "name": f"Local\\MOSLabLab{key.capitalize()}",
            "desc": _LAB_DESCS[key], **_query_state(kind, h),
        })
    return {"pid": os.getpid(), "items": items}


# Operation set: op → (valid kinds, executor). Returns whether it took effect (e.g. acquire failure=False).
def _op_exec(key: str, op: str) -> bool:
    h = _lab_handle(key)
    kind = _LAB_DEFS[key][0]
    if op == "acquire":
        if kind not in ("Mutant", "Semaphore"):
            raise ValueError(op)
        return _wait0(h)
    if op == "release":
        if kind == "Mutant":
            return bool(_k32.ReleaseMutex(h))
        if kind == "Semaphore":
            return bool(_k32.ReleaseSemaphore(h, 1, None))
        raise ValueError(op)
    if op == "wait":
        return _wait0(h)
    if op == "set" and kind == "Event":
        return bool(_k32.SetEvent(h))
    if op == "reset" and kind == "Event":
        return bool(_k32.ResetEvent(h))
    raise ValueError(op)


def lab_op(key: str, op: str) -> dict:
    """Workbench manipulation: runs op and returns the latest state."""
    if key not in _LAB_DEFS:
        raise NotFoundError(f"Lab object {key} does not exist")
    try:
        _op_exec(key, op)
    except ValueError:
        raise NotFoundError(f"Object {key} does not support operation {op}") from None
    return lab_state()


# ================= System enumeration (deep scan + cache) =================

class _HANDLE_ENTRY_EX(ctypes.Structure):
    _fields_ = [("object", ctypes.c_void_p), ("pid", ctypes.c_size_t),
                ("handle", ctypes.c_size_t), ("granted", wt.DWORD),
                ("backtrace", wt.USHORT), ("type_idx", wt.USHORT),
                ("attrs", wt.DWORD), ("reserved", wt.DWORD)]


class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [("Length", wt.USHORT), ("MaximumLength", wt.USHORT), ("Buffer", wt.LPWSTR)]


_SYNC_TYPE_NAMES = ("Mutant", "Semaphore", "Event", "Timer")
_SCAN_TTL = 3.0            # guards against rapid repeat scans (manual trigger + short TTL)
_scan_cache: dict = {"at": 0.0, "types": {}, "entries": [], "agg": None}


def _query_buffer(cls: int) -> bytes | None:
    n = 0x1000000
    while True:
        buf = ctypes.create_string_buffer(n)
        ret = wt.DWORD()
        st = _nt.NtQuerySystemInformation(cls, buf, n, ctypes.byref(ret))
        if st == 0xC0000004:   # STATUS_INFO_LENGTH_MISMATCH
            n *= 2
            if n > 0x20000000:
                return None
            continue
        if st:
            raise NtStatusError(st, "NtQuerySystemInformation", "Handle table scan failed")
        return buf.raw[:ret.value]


def _type_index_names(entries: list[tuple[int, int, int]],
                      anchors: dict[int, str]) -> dict[int, str]:
    """Type index → type name. Type indexes are randomized across systems/reboots, never hard-coded.

    Resolution priority: (1) anchors (objects created by this process; their
    type_idx can be matched directly in the handle table — zero duplication,
    zero risk); (2) duplicate sample handles + NtQueryObject(
    ObjectTypeInformation) — that query itself cannot hang; samples are
    ordered "own process first" (duplicating handles of protected system
    processes always fails, skipped fast).
    """
    buckets: dict[int, list[tuple[int, int]]] = {}
    me = os.getpid()
    for pid, handle, idx in entries:
        buckets.setdefault(idx, []).append((pid, handle))
    out: dict[int, str] = dict(anchors)
    cur = _k32.GetCurrentProcess()
    for idx, samples in buckets.items():
        if idx in out:
            continue
        ordered = sorted(samples, key=lambda ph: (ph[0] != me,))[:64]
        for pid, handle in ordered:
            dup = wt.HANDLE()
            if pid == me:
                # own-process handle: no OpenProcess needed, duplicate directly
                ok = _k32.DuplicateHandle(cur, wt.HANDLE(handle), cur,
                                          ctypes.byref(dup), 0, False, DUPLICATE_SAME_ACCESS)
                if not ok:
                    continue
            else:
                src = _k32.OpenProcess(PROCESS_DUP_HANDLE, False, pid)
                if not src:
                    continue
                ok = _k32.DuplicateHandle(src, wt.HANDLE(handle), cur,
                                          ctypes.byref(dup), 0, False, DUPLICATE_SAME_ACCESS)
                _k32.CloseHandle(src)
                if not ok:
                    continue
            b = ctypes.create_string_buffer(4096)
            st = _nt.NtQueryObject(dup.value, _OBJECT_TYPE_INFORMATION, b, 4096, None)
            _k32.CloseHandle(dup)
            if st:
                continue
            us = ctypes.cast(b, ctypes.POINTER(_UNICODE_STRING)).contents
            if us.Length and us.Buffer:
                out[idx] = us.Buffer
                break
        out.setdefault(idx, f"<type#{idx}>")
    return out


def _anchor_map(entries: list[tuple[int, int, int]]) -> dict[int, str]:
    """This process's own objects' type_idx → type name (a temporary waitable timer supplements the Timer anchor)."""
    me = os.getpid()
    known: dict[int, str] = {_lab_handle(key) & 0xFFFFFFFF: _LAB_DEFS[key][0] for key in _LAB_DEFS}
    timer = _k32.CreateWaitableTimerW(None, False, None)
    if timer:
        known[timer & 0xFFFFFFFF] = "Timer"
    anchors: dict[int, str] = {}
    for pid, handle, idx in entries:
        if pid == me:
            tname = known.get(handle & 0xFFFFFFFF)
            if tname:
                anchors[idx] = tname
    if timer:
        _k32.CloseHandle(timer)
    return anchors


def _scan_raw() -> list[tuple[int, int, str, int]]:
    """Full-system sync handle detail [(pid, handle, type_name, granted)]."""
    raw = _query_buffer(64)   # SystemExtendedHandleInformation
    if raw is None or len(raw) < 16:
        raise NtStatusError(0, "NtQuerySystemInformation", "Handle table scan returned empty")
    count = int.from_bytes(raw[0:8], "little")
    n_entries = (len(raw) - 16) // ctypes.sizeof(_HANDLE_ENTRY_EX)
    n_entries = min(count, n_entries)
    arr = (_HANDLE_ENTRY_EX * n_entries).from_buffer_copy(raw, 16)
    entries = [(arr[i].pid, arr[i].handle, arr[i].type_idx, arr[i].granted) for i in range(n_entries)]
    names = _type_index_names([(p, h, i) for p, h, i, _ in entries], _anchor_map([(p, h, i) for p, h, i, _ in entries]))
    return [(pid, h, names[idx], granted) for pid, h, idx, granted in entries
            if names.get(idx) in _SYNC_TYPE_NAMES]


_MODIFY_STATE_BY_TYPE = {
    "Mutant": "MUTANT_MODIFY_STATE",
    "Semaphore": "SEMAPHORE_MODIFY_STATE",
    "Event": "EVENT_MODIFY_STATE",
    "Timer": "TIMER_MODIFY_STATE",
}


def _access_str(granted: int, tname: str = "") -> list[str]:
    out = []
    if granted & SYNCHRONIZE:
        out.append("SYNCHRONIZE")
    modify = _MODIFY_STATE_BY_TYPE.get(tname)
    for bit, name in _ACCESS_NAMES:
        if name == modify:
            if (granted & bit) == bit:
                out.append(name)
            continue
        if name.endswith("_MODIFY_STATE"):
            continue   # MODIFY_STATE bits mean different things for other types; not mislabeled
        if (granted & bit) == bit and name not in out:
            out.append(name)
    return out or [f"0x{granted:08X}"]


def scan(force: bool = False) -> dict:
    """Deep scan (manual trigger): system-wide sync object aggregation + detail into cache. TTL guards against rapid clicks."""
    t0 = time.monotonic()
    if not force and _scan_cache["agg"] and t0 - _scan_cache["at"] < _SCAN_TTL:
        return _scan_cache["agg"]
    detail = _scan_raw()
    types: dict[str, int] = {}
    by_proc: dict[int, dict[str, list[dict]]] = {}
    for pid, handle, tname, granted in detail:
        types[tname] = types.get(tname, 0) + 1
        by_proc.setdefault(pid, {}).setdefault(tname, []).append(
            {"handle": f"0x{handle:X}", "type": tname, "access": _access_str(granted, tname)})
    from moslab.core import procs as procs_core
    names = {it["pid"]: it["name"] for it in procs_core._snapshot_raw()}
    procs = []
    for pid, counts in sorted(by_proc.items(), key=lambda kv: -sum(len(v) for v in kv[1].values())):
        procs.append({
            "pid": pid, "name": names.get(pid, "(exited)"),
            "total": sum(len(v) for v in counts.values()),
            "counts": {t: len(v) for t, v in sorted(counts.items())},
        })
    agg = {"at": time.time(), "elapsed": round(time.monotonic() - t0, 3),
           "total": len(detail), "types": types, "procs": procs}
    _scan_cache["at"] = t0
    _scan_cache["agg"] = agg
    _scan_cache["entries"] = by_proc
    return agg


def proc_handles(pid: int) -> dict:
    """Deep tier: sync handle details for a process (filtered from cache; scans first if no cache)."""
    if not _scan_cache["agg"] or pid not in _scan_cache["entries"]:
        scan()
    got = _scan_cache["entries"].get(pid, {})
    items = [it for lst in got.values() for it in lst]
    return {"pid": pid, "total": len(items),
            "items": items[:500], "truncated": len(items) > 500}


# ================= Single-handle inspection (deep tier) =================

def handle_info(pid: int, handle: int) -> dict:
    """Deep tier: duplicate the target handle → type name + object name (timeout thread prevents hangs) + type state."""
    src = _k32.OpenProcess(PROCESS_DUP_HANDLE, False, pid)
    if not src:
        raise NotFoundError(f"Process {pid} cannot be opened (protected or exited)")
    dup = wt.HANDLE()
    ok = _k32.DuplicateHandle(src, wt.HANDLE(handle), _k32.GetCurrentProcess(),
                              ctypes.byref(dup), 0, False, DUPLICATE_SAME_ACCESS)
    _k32.CloseHandle(src)
    if not ok:
        raise NotFoundError(f"Handle 0x{handle:X} cannot be duplicated (may be closed)")
    try:
        return _inspect_dup(dup.value)
    finally:
        _k32.CloseHandle(dup)


def _object_name_safe(h: int, timeout: float = 0.5) -> str | None:
    """Object name query (ObjectNameInformation) with a timeout thread —
    past lesson: for some objects (File/Key/ALPC) this call blocks in the
    kernel forever; sync types are usually safe but we keep the safeguard."""
    box: dict = {}

    def work():
        b = ctypes.create_string_buffer(4096)
        ret = wt.DWORD()
        st = _nt.NtQueryObject(h, _OBJECT_NAME_INFORMATION, b, 4096, ctypes.byref(ret))
        if st:
            box["name"] = None
            return
        us = ctypes.cast(b, ctypes.POINTER(_UNICODE_STRING)).contents
        box["name"] = us.Buffer if us.Length and us.Buffer else None

    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        return "<timeout>"
    return box.get("name")


def _inspect_dup(h: int) -> dict:
    b = ctypes.create_string_buffer(4096)
    st = _nt.NtQueryObject(h, _OBJECT_TYPE_INFORMATION, b, 4096, None)
    if st:
        raise NtStatusError(st, "NtQueryObject", "Type info query failed")
    us = ctypes.cast(b, ctypes.POINTER(_UNICODE_STRING)).contents
    tname = us.Buffer if us.Length and us.Buffer else "(unnamed)"
    out: dict = {"type": tname}
    if tname in _SYNC_TYPE_NAMES:
        name = _object_name_safe(h)
        out["name"] = name
        try:
            out["state"] = _query_state(tname, h)
        except NtStatusError as e:
            out["state"] = None
            out["stateError"] = e.message
    return out
