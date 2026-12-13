# -*- coding: utf-8 -*-
"""Memory Management / wslab: working-set behavior lab (live experiments).

Scope boundary (deliberate write module — the mm block's designated hands-on):
- Trim (EmptyWorkingSet) and WS min/max limits (SetProcessWorkingSetSizeEx)
  act only on the explicitly selected target process, opened with
  PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA | PROCESS_VM_READ; targets
  that cannot be opened that way surface a structured error and the frontend
  keeps their buttons disabled (neutral, no permission talk).
- Page locking (VirtualLock) exists only in process-local form (the API has
  no cross-process variant), so it is strictly self-process (os.getpid()).
- Quick layer: /snapshot (GetProcessMemoryInfo + GetProcessWorkingSetSizeEx)
  and /system (GetPerformanceInfo + EnumPageFiles) are millisecond-scale;
  polling them is the frontend's business (visible-page-only).
- Initial WS limits are captured per pid on first sight so experiments can be
  rolled back without guessing defaults.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import time

from moslab.core import addrspace
from moslab.core.errors import MoslabError

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

PROCESS_QUERY_INFORMATION = addrspace.PROCESS_QUERY_INFORMATION
PROCESS_SET_QUOTA = 0x0100
PROCESS_VM_READ = addrspace.PROCESS_VM_READ

MEM_COMMIT = 0x1000
MEM_RESERVE = 0x2000
MEM_RELEASE = 0x8000
PAGE_READWRITE = 0x04

LOCK_BLOCK_DEFAULT_MB = 8

# 64-bit handle safety: explicit argtypes (kernel32 lesson)
k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
k32.OpenProcess.restype = ctypes.c_void_p
k32.VirtualAlloc.argtypes = [ctypes.c_void_p, ctypes.c_size_t, wt.DWORD, wt.DWORD]
k32.VirtualAlloc.restype = ctypes.c_void_p
k32.VirtualLock.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
k32.VirtualUnlock.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
k32.VirtualFree.argtypes = [ctypes.c_void_p, ctypes.c_size_t, wt.DWORD]


class _PMC(ctypes.Structure):
    _fields_ = [("cb", wt.DWORD), ("PageFaultCount", wt.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]


class _PERF_INFO(ctypes.Structure):
    _fields_ = [("cb", wt.DWORD),
                ("CommitTotal", ctypes.c_size_t), ("CommitLimit", ctypes.c_size_t),
                ("CommitPeak", ctypes.c_size_t),
                ("PhysicalTotal", ctypes.c_size_t), ("PhysicalAvailable", ctypes.c_size_t),
                ("SystemCache", ctypes.c_size_t),
                ("KernelTotal", ctypes.c_size_t), ("KernelPaged", ctypes.c_size_t),
                ("KernelNonpaged", ctypes.c_size_t),
                ("PageSize", wt.DWORD), ("HandleCount", wt.DWORD),
                ("ProcessCount", wt.DWORD), ("ThreadCount", wt.DWORD)]


class _PAGEFILE_INFO(ctypes.Structure):
    _fields_ = [("cb", wt.DWORD), ("Reserved", wt.DWORD),
                ("TotalSize", wt.DWORD),       # KB
                ("TotalInUse", wt.DWORD),      # KB
                ("PeakUsage", wt.DWORD)]       # KB


_ENUM_PAGE_FILE_PROC = ctypes.WINFUNCTYPE(
    wt.BOOL, ctypes.c_void_p, ctypes.POINTER(_PAGEFILE_INFO), wt.LPCWSTR)
psapi.EnumPageFilesW.argtypes = [_ENUM_PAGE_FILE_PROC, ctypes.c_void_p]
psapi.EnumPageFilesW.restype = wt.BOOL

# GetProcessWorkingSetSizeEx / SetProcessWorkingSetSizeEx live in kernel32
# (plain names); EmptyWorkingSet only exists there as K32EmptyWorkingSet.
# Every handle-taking function gets explicit argtypes (64-bit truncation).
psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wt.DWORD]
k32.GetProcessWorkingSetSizeEx.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
                                           ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(wt.DWORD)]
k32.SetProcessWorkingSetSizeEx.argtypes = [ctypes.c_void_p, ctypes.c_size_t,
                                           ctypes.c_size_t, wt.DWORD]
EmptyWorkingSet = k32.K32EmptyWorkingSet
EmptyWorkingSet.argtypes = [ctypes.c_void_p]

_initial_limits: dict[int, tuple[int, int]] = {}   # pid -> (min_bytes, max_bytes) at first sight
_lock_state: dict = {}                             # self-process lock block: {base, size, locked}


def _open_writable(pid: int) -> int:
    h = k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA | PROCESS_VM_READ, False, pid)
    return h or 0


def _open_read(pid: int) -> int:
    h = k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    return h or 0


def _close(h: int) -> None:
    if h:
        k32.CloseHandle(h)


def _proc_name(pid: int) -> str:
    h = addrspace._open(pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if addrspace.k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
        return ""
    finally:
        addrspace._close(h)


def _pm_counters(h: int) -> dict:
    pmc = _PMC()
    pmc.cb = ctypes.sizeof(pmc)
    if not psapi.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
        raise MoslabError("wsl_counters_failed", f"GetProcessMemoryInfo failed (err={ctypes.get_last_error()})")
    return {"page_faults": int(pmc.PageFaultCount),
            "ws_bytes": int(pmc.WorkingSetSize),
            "ws_peak_bytes": int(pmc.PeakWorkingSetSize)}


# GetProcessWorkingSetSizeEx / SetProcessWorkingSetSizeEx / EmptyWorkingSet are
# GetProcessWorkingSetSizeEx / SetProcessWorkingSetSizeEx live in kernel32
# (plain names; EmptyWorkingSet only as K32EmptyWorkingSet there)
psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wt.DWORD]


def _ws_limits(h: int) -> tuple[int, int]:
    lo, hi, flags = ctypes.c_size_t(), ctypes.c_size_t(), wt.DWORD()
    if not k32.GetProcessWorkingSetSizeEx(h, ctypes.byref(lo), ctypes.byref(hi), ctypes.byref(flags)):
        raise MoslabError("wsl_limits_failed", f"GetProcessWorkingSetSizeEx failed (err={ctypes.get_last_error()})")
    return int(lo.value), int(hi.value)


def snapshot(pid: int) -> dict:
    """Quick layer: memory counters + WS limits + writability. Millisecond-scale."""
    hw = _open_writable(pid)
    writable = bool(hw)
    hr = hw or _open_read(pid)
    if not hr:
        raise MoslabError("wsl_open_failed", f"Process {pid} cannot be opened for read")
    try:
        snap = _pm_counters(hr)
        lo, hi = _ws_limits(hr)
        if pid not in _initial_limits:
            _initial_limits[pid] = (lo, hi)
        out = {"pid": pid, "name": _proc_name(pid) or "(access denied)",
               "self": pid == os.getpid(), "writable": writable,
               "limits": {"min_bytes": lo, "max_bytes": hi,
                          "initial": {"min_bytes": _initial_limits[pid][0],
                                      "max_bytes": _initial_limits[pid][1]}},
               **snap}
        return out
    finally:
        _close(hr)
        _close(hw)


def system_info() -> dict:
    """Quick layer, system side: commit charge + pagefile list (3.6.5 / 3.5.2).

    GetPerformanceInfo's tail (Handle/Process/Thread counts) gained extra
    fields on newer builds (kernel reports cb=104 vs the documented 96) and
    their layout is shifting, so only the stable documented prefix is parsed:
    cb + 9 SIZE_T page counts + PageSize at the documented offsets. The buffer
    grows by SIZE_T steps on ERROR_MORE_DATA (24) to stay forward-compatible.
    """
    buf = ctypes.create_string_buffer(256)
    ctypes.cast(buf, ctypes.POINTER(wt.DWORD)).contents.value = ctypes.sizeof(_PERF_INFO)
    cb = ctypes.sizeof(_PERF_INFO)
    ok = False
    while cb <= 200:
        if k32.K32GetPerformanceInfo(buf, wt.DWORD(cb)):
            ok = True
            break
        if ctypes.get_last_error() != 24:   # ERROR_MORE_DATA -> grow and retry
            break
        cb += 8
    if not ok:
        raise MoslabError("wsl_perf_failed", f"GetPerformanceInfo failed (err={ctypes.get_last_error()})")
    counts = ctypes.cast(buf, ctypes.POINTER(ctypes.c_size_t * 10)).contents
    (commit_total, commit_limit, commit_peak, phys_total, phys_avail,
     system_cache, kernel_total, kernel_paged, kernel_nonpaged) = (counts[i] for i in range(1, 10))
    page_size = int.from_bytes(buf.raw[80:84], "little")
    pagefiles: list[dict] = []

    def _cb(_ctx, info, name):
        try:
            pagefiles.append({"name": str(name),
                              "total": int(info.contents.TotalSize) * 1024,
                              "in_use": int(info.contents.TotalInUse) * 1024,
                              "peak": int(info.contents.PeakUsage) * 1024})
        except Exception:
            pass
        return True

    psapi.EnumPageFilesW(_ENUM_PAGE_FILE_PROC(_cb), None)
    out = {
        "commit_total": commit_total * page_size,
        "commit_limit": commit_limit * page_size,
        "commit_peak": commit_peak * page_size,
        "phys_total": phys_total * page_size,
        "phys_avail": phys_avail * page_size,
        "system_cache": system_cache * page_size,
        "kernel_paged": kernel_paged * page_size,
        "kernel_nonpaged": kernel_nonpaged * page_size,
        "page_size": page_size,
        "pagefiles": pagefiles,
    }
    for key in ("commit_total", "commit_limit", "commit_peak", "phys_total",
                "phys_avail", "system_cache", "kernel_paged", "kernel_nonpaged"):
        out[key + "_h"] = addrspace._human(out[key])
    return out


def trim(pid: int) -> dict:
    """Experiment: EmptyWorkingSet on the explicit target; before/after counters."""
    h = _open_writable(pid)
    if not h:
        raise MoslabError("wsl_not_writable", f"Process {pid} does not accept working set writes")
    try:
        before = _pm_counters(h)
        if not EmptyWorkingSet(h):
            raise MoslabError("wsl_trim_failed", f"EmptyWorkingSet failed (err={ctypes.get_last_error()})")
        after = _pm_counters(h)
        return {"pid": pid, "before": before, "after": after, "ts": int(time.time())}
    finally:
        _close(h)


def set_limits(pid: int, min_bytes: int, max_bytes: int) -> dict:
    """Experiment: SetProcessWorkingSetSizeEx (soft limits, flags = 0). Page-aligned."""
    if min_bytes > max_bytes:
        raise MoslabError("wsl_bad_limits", "Minimum must not exceed maximum")
    page = 4096
    min_bytes = max(4096, (min_bytes // page) * page)
    max_bytes = max(min_bytes, (max_bytes // page) * page)
    h = _open_writable(pid)
    if not h:
        raise MoslabError("wsl_not_writable", f"Process {pid} does not accept working set writes")
    try:
        if not k32.SetProcessWorkingSetSizeEx(h, ctypes.c_size_t(min_bytes),
                                                ctypes.c_size_t(max_bytes), wt.DWORD(0)):
            raise MoslabError("wsl_limits_set_failed",
                              f"SetProcessWorkingSetSizeEx failed (err={ctypes.get_last_error()})")
        lo, hi = _ws_limits(h)
        return {"pid": pid, "limits": {"min_bytes": lo, "max_bytes": hi}}
    finally:
        _close(h)


# ---- self-process page locking (3.6.4; cross-process locking has no user-mode API) ----

def lock_state() -> dict:
    if not _lock_state:
        return {"active": False}
    return {"active": True, "base": f"0x{_lock_state['base']:012X}",
            "size": _lock_state["size"], "size_h": addrspace._human(_lock_state["size"]),
            "pages": _lock_state["size"] // 4096, "locked": _lock_state["locked"]}


def alloc_lock(size_mb: int = LOCK_BLOCK_DEFAULT_MB) -> dict:
    """Self only: allocate committed memory, touch every page, VirtualLock it.

    VirtualLock counts locked pages against the process working-set quota
    (ERROR_WORKING_SET_QUOTA when the block exceeds the current max), so the
    WS max is raised first and restored on unlock — itself a live demo of the
    quota semantics from 3.5.1.
    """
    if _lock_state:
        raise MoslabError("wsl_lock_exists", "A locked block already exists, unlock and release it first")
    size = max(1, min(int(size_mb), 64)) * 1024 * 1024
    h = _open_writable(os.getpid())
    if not h:
        raise MoslabError("wsl_not_writable", "Own process cannot be opened for write")
    try:
        orig_min, orig_max = _ws_limits(h)
        pid = os.getpid()
        if pid not in _initial_limits:   # capture defaults before any experiment bumps them
            _initial_limits[pid] = (orig_min, orig_max)
        # locked pages count against the working-set MINIMUM quota (verified:
        # raising the soft min makes VirtualLock succeed; hard-enable flags
        # return ERROR_INVALID_PARAMETER here), so raise the min by block size
        new_min = orig_min + size + 1048576
        new_max = max(orig_max, new_min)
        if new_min > orig_min:
            if not k32.SetProcessWorkingSetSizeEx(h, ctypes.c_size_t(new_min),
                                                  ctypes.c_size_t(new_max), wt.DWORD(0)):
                raise MoslabError("wsl_limits_set_failed",
                                  f"SetProcessWorkingSetSizeEx failed (err={ctypes.get_last_error()})")
        base = k32.VirtualAlloc(None, ctypes.c_size_t(size), MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE)
        if not base:
            raise MoslabError("wsl_alloc_failed", f"VirtualAlloc failed (err={ctypes.get_last_error()})")
        try:
            buf = (ctypes.c_char * size).from_address(base)
            for off in range(0, size, 4096):
                buf[off:off + 1] = b"M"     # touch: demand-zero soft faults pull pages into the WS
            if not k32.VirtualLock(ctypes.c_void_p(base), ctypes.c_size_t(size)):
                raise MoslabError("wsl_lock_failed", f"VirtualLock failed (err={ctypes.get_last_error()})")
            _lock_state.update({"base": base, "size": size, "locked": True,
                                "orig_limits": (orig_min, orig_max)})
            return lock_state()
        except Exception:
            k32.VirtualFree(ctypes.c_void_p(base), 0, MEM_RELEASE)
            raise
    finally:
        _close(h)


def unlock_free() -> dict:
    """Self only: VirtualUnlock + release the lock block + restore WS limits."""
    if not _lock_state:
        raise MoslabError("wsl_lock_absent", "No locked block")
    base, size = _lock_state["base"], _lock_state["size"]
    ok_unlock = k32.VirtualUnlock(ctypes.c_void_p(base), ctypes.c_size_t(size))
    ok_free = k32.VirtualFree(ctypes.c_void_p(base), 0, MEM_RELEASE)
    h = _open_writable(os.getpid())
    if h:
        try:
            orig_min, orig_max = _lock_state.get("orig_limits", (None, None))
            if orig_min is not None:
                k32.SetProcessWorkingSetSizeEx(h, ctypes.c_size_t(orig_min),
                                               ctypes.c_size_t(orig_max), wt.DWORD(0))
        finally:
            _close(h)
    _lock_state.clear()
    if not (ok_unlock and ok_free):
        raise MoslabError("wsl_unlock_failed",
                          f"Unlock/free failed (unlock={ok_unlock} free={ok_free} err={ctypes.get_last_error()})")
    return {"active": False}
