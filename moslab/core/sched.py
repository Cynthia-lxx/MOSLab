# -*- coding: utf-8 -*-
"""Scheduling section (MOS 2.4) core layer: local scheduling foundation + priority workbench + system-wide scheduling differential.

Three-tier structure (isomorphic to the syncobjects section):
- Local scheduling foundation (fast tier, auto-loaded): core topology + per-core
  time differential via NtQuerySystemInformation(
  SystemProcessorPerformanceInformation=8) for utilization (milliseconds;
  the local Win11 24H2 requires an exact length for this class: 48 bytes
  per core, total = cores×48).
- Priority workbench (read/write, defaults to this service process, any
  target process selectable via the picker): PriorityClass six levels,
  dynamic boost toggle, AffinityMask per-core checkboxes, per-thread
  relative priority — all genuinely call the kernel and read back.
- System-wide scheduling differential (deep scan, manual trigger + cache):
  diffs each thread's Kernel/User time between two process snapshots,
  outputting a ranking of threads actually scheduled within the window —
  the live dimension of "who is competing for CPU", complementary to (not
  duplicating) the static enumeration in the processes section.

Safety boundary: writes act on an explicitly specified target process
(OpenProcess + PROCESS_SET_INFORMATION; insufficient access raises instead
of degrading); this service process itself keeps an "at least two cores"
affinity guard.
"""
from __future__ import annotations

import ctypes
import os
import time
from ctypes import wintypes as wt

from moslab.core.errors import NtStatusError
from moslab.core.errors import NotFoundError

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_nt = ctypes.WinDLL("ntdll")

# ---- prototype declarations (64-bit-safe handle pattern) ----
_k32.GetSystemInfo.argtypes = (ctypes.c_void_p,)
_k32.GetPriorityClass.argtypes = (wt.HANDLE,)
_k32.GetPriorityClass.restype = wt.DWORD
_k32.SetPriorityClass.argtypes = (wt.HANDLE, wt.DWORD)
_k32.SetPriorityClass.restype = wt.BOOL
_k32.GetProcessPriorityBoost.argtypes = (wt.HANDLE, ctypes.POINTER(wt.BOOL))
_k32.SetProcessPriorityBoost.argtypes = (wt.HANDLE, wt.BOOL)
_k32.GetProcessAffinityMask.argtypes = (wt.HANDLE, ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(ctypes.c_size_t))
_k32.SetProcessAffinityMask.argtypes = (wt.HANDLE, ctypes.c_size_t)
_k32.SetProcessAffinityMask.restype = wt.BOOL
_k32.OpenThread.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
_k32.OpenThread.restype = wt.HANDLE
_k32.GetThreadPriority.argtypes = (wt.HANDLE,)
_k32.GetThreadPriority.restype = ctypes.c_long
_k32.SetThreadPriority.argtypes = (wt.HANDLE, ctypes.c_long)
_k32.SetThreadPriority.restype = wt.BOOL
_k32.OpenProcess.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
_k32.OpenProcess.restype = wt.HANDLE
_k32.GetCurrentProcess.argtypes = ()
_k32.GetCurrentProcess.restype = wt.HANDLE
_k32.GetCurrentProcessId.argtypes = ()
_k32.GetCurrentProcessId.restype = wt.DWORD
_k32.CloseHandle.argtypes = (wt.HANDLE,)
_k32.CloseHandle.restype = wt.BOOL

_nt.NtQuerySystemInformation.argtypes = (ctypes.c_ulong, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
_nt.NtQuerySystemInformation.restype = ctypes.c_long

THREAD_QUERY_INFORMATION = 0x0040
THREAD_SET_INFORMATION = 0x0020
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_SET_INFORMATION = 0x0200

# PriorityClass: key (frontend/API vocabulary) ↔ native value
PRIORITY_CLASSES = {
    "idle": 0x40,
    "below_normal": 0x4000,
    "normal": 0x20,
    "above_normal": 0x8000,
    "high": 0x80,
    "realtime": 0x100,
}
_VALUE_CLASS = {v: k for k, v in PRIORITY_CLASSES.items()}

# Settable levels for per-thread relative priority (THREAD_BASE_PRIORITY semantic range)
THREAD_PRIORITY_MIN, THREAD_PRIORITY_MAX = -7, 7

_sysinfo = None


def _system_info():
    global _sysinfo
    if _sysinfo is None:
        class _SI(ctypes.Structure):
            class _U(ctypes.Union):
                class _S(ctypes.Structure):
                    _fields_ = [("arch", wt.WORD), ("rsv", wt.WORD)]
                _fields_ = [("oem", wt.DWORD)]
            _anonymous_ = ("u",)
            _fields_ = [("u", _U), ("pageSize", wt.DWORD),
                        ("minAddr", wt.LPVOID), ("maxAddr", wt.LPVOID),
                        ("activeMask", ctypes.c_size_t), ("nProc", wt.DWORD),
                        ("procType", wt.DWORD), ("granularity", wt.DWORD),
                        ("level", wt.WORD), ("revision", wt.WORD)]
        si = _SI()
        _k32.GetSystemInfo(ctypes.byref(si))
        _sysinfo = {"nproc": si.nProc, "mask": si.activeMask}
    return _sysinfo


# ================= Local scheduling foundation (fast tier) =================

_core_baseline: list | None = None


def _per_core_times() -> list[tuple[int, int, int]]:
    """Per-core (Idle, Kernel, User) 100ns counters. The local system requires
    an exact length for this class: total = cores×48 (6 QWORDs per core:
    Idle/Kernel/User/Dpc/Interrupt/Reserved)."""
    nproc = _system_info()["nproc"]
    n = nproc * 48
    buf = ctypes.create_string_buffer(n)
    ret = wt.ULONG()
    st = _nt.NtQuerySystemInformation(8, buf, n, ctypes.byref(ret))
    if st:
        raise NtStatusError(st, "NtQuerySystemInformation", "Per-core time query failed")
    stride = ret.value // nproc
    raw = buf.raw
    out = []
    for i in range(nproc):
        base = i * stride
        out.append(tuple(int.from_bytes(raw[base + k * 8: base + k * 8 + 8], "little", signed=True)
                         for k in range(3)))
    return out


def topology() -> dict:
    """Fast tier: core topology + per-core utilization. The first call has no baseline (busy=None); calling it establishes the baseline."""
    global _core_baseline
    info = _system_info()
    times = _per_core_times()
    busy = None
    if _core_baseline and len(_core_baseline) == len(times):
        busy = []
        for (aI, aK, aU), (bI, bK, bU) in zip(_core_baseline, times):
            dI, dK, dU = bI - aI, bK - aK, bU - aU
            total = dI + dK + dU
            busy.append(round(100.0 * (dK + dU) / total, 1) if total > 0 else None)
    _core_baseline = times
    return {
        "nproc": info["nproc"],
        "systemMask": info["mask"],
        "cores": [{"i": i, "busy": (busy[i] if busy else None)} for i in range(info["nproc"])],
    }


# ================= Priority workbench (this process + optional target process) =================

def _proc_info(pid: int) -> tuple[str, list[dict]]:
    """Target process's image name and thread table (tid / kernel KPRIORITY); reuses the procs snapshot."""
    from moslab.core import procs as procs_core
    for it in procs_core._snapshot_raw():
        if it["pid"] == pid:
            return it["name"], [{"tid": t["tid"], "priority": t["priority"],
                                 "basePriority": t["basePriority"]} for t in it["_threads"]]
    return "", []


def _open_proc(pid: int, write: bool) -> int:
    access = PROCESS_QUERY_LIMITED_INFORMATION | (PROCESS_SET_INFORMATION if write else 0)
    h = _k32.OpenProcess(access, False, pid)
    if not h:
        raise NotFoundError(f"Process {pid} cannot be opened (exited or access denied)")
    return h


def proc_state(pid: int | None = None) -> dict:
    """Process scheduling state: class / boost / affinity / per-thread relative priority.

    When pid is None, acts on this service process (pseudo-handle, no
    OpenProcess involved).
    """
    is_self = pid in (None, os.getpid())
    if is_self:
        pid = os.getpid()
        handle = _k32.GetCurrentProcess()
    else:
        pid = int(pid)
        handle = _open_proc(pid, write=False)
    try:
        cls = _k32.GetPriorityClass(handle)
        boost = wt.BOOL()
        _k32.GetProcessPriorityBoost(handle, ctypes.byref(boost))
        proc_mask = ctypes.c_size_t()
        sys_mask = ctypes.c_size_t()
        _k32.GetProcessAffinityMask(handle, ctypes.byref(proc_mask), ctypes.byref(sys_mask))
        name, own = _proc_info(pid)
        threads = []
        for t in own:
            h = _k32.OpenThread(THREAD_QUERY_INFORMATION, False, t["tid"])
            rel = _k32.GetThreadPriority(h) if h else None
            if h:
                _k32.CloseHandle(h)
            threads.append({**t, "relPriority": rel})
        if not cls:
            raise NotFoundError(f"Cannot read the scheduling state of process {pid} (access denied)")
        return {
            "pid": pid,
            "self": is_self,
            "name": name,
            "priorityClass": _VALUE_CLASS.get(cls, f"0x{cls:X}"),
            "boostDisabled": bool(boost.value),
            "affinity": proc_mask.value,
            "systemMask": sys_mask.value,
            "threads": threads,
        }
    finally:
        if not is_self:
            _k32.CloseHandle(handle)


def proc_op(pid: int | None, target: str, op: str, value, key: int | None = None) -> dict:
    """Workbench operation (writes the target process, None=this service process); returns the latest proc_state.

    target=proc: op ∈ class(key) / boost(bool) / affinity(mask int)
    target=thread: op=priority (value=relative level -7..7, key=tid)
    """
    is_self = pid in (None, os.getpid())
    if is_self:
        handle = _k32.GetCurrentProcess()
    else:
        handle = _open_proc(int(pid), write=True)
    try:
        if target == "proc":
            if op == "class":
                if value not in PRIORITY_CLASSES:
                    raise NotFoundError(f"Unknown priority class {value}")
                if not _k32.SetPriorityClass(handle, PRIORITY_CLASSES[value]):
                    raise NtStatusError(0, "SetPriorityClass", "Priority class update failed")
            elif op == "boost":
                # value = desired boostDisabled state (same name as the proc_state field, unambiguous)
                if not _k32.SetProcessPriorityBoost(handle, bool(value)):
                    raise NtStatusError(0, "SetProcessPriorityBoost", "Priority boost update failed")
            elif op == "affinity":
                mask = int(value)
                info = _system_info()
                if mask <= 0 or mask & ~info["mask"]:
                    raise NotFoundError("Affinity mask exceeds the system core set")
                if is_self and mask & (mask - 1) == 0:
                    raise NotFoundError("At least two cores must remain")
                if not _k32.SetProcessAffinityMask(handle, mask):
                    raise NtStatusError(0, "SetProcessAffinityMask", "Affinity update failed")
            else:
                raise NotFoundError(f"Unknown operation {op}")
        elif target == "thread":
            tid = int(key)
            level = int(value)
            if not (THREAD_PRIORITY_MIN <= level <= THREAD_PRIORITY_MAX):
                raise NotFoundError(f"Relative priority {level} out of range -7 to +7")
            tgt = pid if pid is not None else os.getpid()
            if not any(t["tid"] == tid for t in _proc_info(int(tgt))[1]):
                raise NotFoundError(f"Thread {tid} does not belong to the target process")
            h = _k32.OpenThread(THREAD_QUERY_INFORMATION | THREAD_SET_INFORMATION, False, tid)
            if not h:
                raise NotFoundError(f"Thread {tid} cannot be opened")
            try:
                if not _k32.SetThreadPriority(h, level):
                    raise NtStatusError(0, "SetThreadPriority", "Thread priority update failed")
            finally:
                _k32.CloseHandle(h)
        else:
            raise NotFoundError(f"Unknown target {target}")
    finally:
        if not is_self:
            _k32.CloseHandle(handle)
    return proc_state(pid)


def self_state() -> dict:
    """Scheduling state of this service process (compatibility alias of proc_state)."""
    return proc_state(None)


def self_op(target: str, op: str, value, key: int | None = None) -> dict:
    """Workbench operation (writes this own process; compatibility alias of proc_op)."""
    return proc_op(None, target, op, value, key)


# ================= System-wide scheduling differential (deep scan) =================

_SCAN_TTL = 2.0            # guards against rapid repeat clicks
_scan_cache: dict = {"at": 0.0, "agg": None}


def snapshot(window: float = 1.0, force: bool = False) -> dict:
    """Deep scan (manual trigger): per-thread CPU-time differential ranking within the window.

    The two snapshots inside a request are window seconds apart (the window
    is reported honestly); the TTL guards against rapid clicks.
    """
    t0 = time.monotonic()
    if not force and _scan_cache["agg"] and t0 - _scan_cache["at"] < _SCAN_TTL:
        return _scan_cache["agg"]
    window = min(max(float(window), 0.3), 3.0)
    from moslab.core import procs as procs_core
    items_a = procs_core._snapshot_raw()
    a = _thread_times(items_a)
    time.sleep(window)
    items_b = procs_core._snapshot_raw()
    b = _thread_times(items_b)
    names = {it["pid"]: it["name"] for it in items_b}
    total = 0.0
    rows = []
    for pid, threads in b.items():
        old = a.get(pid, {})
        for tid, t2 in threads.items():
            d = max(0.0, t2 - old.get(tid, 0.0))
            total += d
            if d > 0:
                rows.append({"pid": pid, "name": names.get(pid, "(exited)"),
                             "tid": tid, "cpuMs": d * 1000.0})
    rows.sort(key=lambda r: -r["cpuMs"])
    top = rows[:24]
    for r in top:
        r["share"] = round(100.0 * r["cpuMs"] / (total * 1000.0), 2) if total > 0 else 0.0
    agg = {
        "at": time.time(),
        "window": round(time.monotonic() - t0, 3),
        "totalMs": round(total * 1000.0, 1),
        "nproc": _system_info()["nproc"],
        "threads": top,
        "active": sum(1 for r in rows if r["pid"] != 0),
    }
    _scan_cache["at"] = t0
    _scan_cache["agg"] = agg
    return agg


def _thread_times(items: list[dict]) -> dict[int, dict[int, float]]:
    out = {}
    for it in items:
        out[it["pid"]] = {t["tid"]: t["kernelTime"] + t["userTime"] for t in it["_threads"]}
    return out
