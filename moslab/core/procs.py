# -*- coding: utf-8 -*-
"""NT snapshot layer for the processes & threads section (implemented 2026-12-08).

Fully read-only: the data source is
NtQuerySystemInformation(SystemProcessInformation); a full snapshot of
processes (PID/PPID/session/times/working set/handle count) and threads
(TID/state/wait reason/priority/context switches/start address) is obtained
without opening any handle to the target processes.

Two-tier probing discipline (the user's compute-scheduling principle):
- Fast tier snapshot(): milliseconds; may be called automatically on
  process-list page mount/auto refresh;
- Deep tier threads(): called only for a selected process; start addresses
  are attributed to modules (reuses addrspace's
  OpenProcess(QUERY_LIMITED|VM_READ) + EnumProcessModulesEx).

Layout: the header (up to SessionId) and thread records (0x50) are identical
across Windows versions; the middle section on Win11 24H2+ gains 3 extra
8-byte fields, shifting the tail (measured: PageDirectoryBase at 0x70 and
the thread array starting at 0x100 instead of the classic 0xE8). Therefore
the thread array start is derived dynamically from NextEntryOffset
(NextEntryOffset - 0x50×thread count), and tail fields such as working set
are read backwards from the thread-array start. ImageName.Buffer is not
NUL-terminated; slice it manually by Length with wstring_at.
"""
from __future__ import annotations

import bisect
import ctypes
import os
from ctypes import wintypes as wt

from moslab.core import addrspace
from moslab.core.errors import MoslabError, NotFoundError

_ntdll = ctypes.WinDLL("ntdll", use_last_error=True)
_k32 = ctypes.WinDLL("kernel32", use_last_error=True)

_SystemProcessInformation = 5
_HUNDRED_NS = 1e7   # FILETIME: 100ns units per second


class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [("Length", wt.USHORT), ("MaximumLength", wt.USHORT),
                ("Buffer", ctypes.c_void_p)]


class _CLIENT_ID(ctypes.Structure):
    _fields_ = [("ProcessId", ctypes.c_void_p), ("ThreadId", ctypes.c_void_p)]


class _SYSTEM_THREAD_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("KernelTime", ctypes.c_longlong),
        ("UserTime", ctypes.c_longlong),
        ("CreateTime", ctypes.c_longlong),
        ("WaitTime", wt.DWORD),
        ("StartAddress", ctypes.c_void_p),
        ("ClientId", _CLIENT_ID),
        ("Priority", ctypes.c_long),
        ("BasePriority", ctypes.c_long),
        ("ContextSwitches", wt.DWORD),
        ("ThreadState", wt.DWORD),
        ("WaitReason", wt.DWORD),
    ]


class _SYSTEM_PROCESS_INFORMATION(ctypes.Structure):
    """Header only, up to SessionId (identical across Windows versions).

    Field offsets after the header drift across versions (on the local Win11
    24H2+ build the region around PageDirectoryBase has 3 extra 8-byte
    fields versus the classic layout: measured PageDirectoryBase at 0x70 and
    the thread array starting at 0x100 instead of the classic 0xE8).
    Therefore tail fields such as working set are always read with the
    "derive backwards from the thread-array start" dynamic offsets; the
    layout is never hard-coded."""
    _fields_ = [
        ("NextEntryOffset", wt.DWORD),
        ("NumberOfThreads", wt.DWORD),
        ("WorkingSetPrivateSize", ctypes.c_longlong),
        ("HardFaultCount", wt.DWORD),
        ("NumberOfThreadsHighWatermark", wt.DWORD),
        ("CycleTime", ctypes.c_ulonglong),
        ("CreateTime", ctypes.c_longlong),
        ("UserTime", ctypes.c_longlong),
        ("KernelTime", ctypes.c_longlong),
        ("ImageName", _UNICODE_STRING),
        ("BasePriority", ctypes.c_long),
        ("UniqueProcessId", ctypes.c_void_p),
        ("InheritedFromUniqueProcessId", ctypes.c_void_p),
        ("HandleCount", wt.DWORD),
        ("SessionId", wt.DWORD),
    ]


THREAD_STATES = {
    0: "Initialized", 1: "Ready", 2: "Running", 3: "Standby",
    4: "Terminated", 5: "Waiting", 6: "Transition", 7: "Unknown",
}
WAIT_REASONS = {
    0: "Executive", 1: "FreePage", 2: "PageIn", 3: "PoolAllocation",
    4: "DelayExecution", 5: "Suspended", 6: "UserRequest", 7: "WrExecutive",
    8: "WrFreePage", 9: "WrPageIn", 10: "WrPoolAllocation",
    11: "WrDelayExecution", 12: "WrSuspended", 13: "WrUserRequest",
    14: "WrEventPair", 15: "WrQueue", 16: "WrLpcReceive", 17: "WrLpcReply",
    18: "WrVirtualMemory", 19: "WrPageOut", 20: "WrRendezvous",
    21: "WrKeyedEvent", 22: "WrTerminated", 23: "WrProcessInSwap",
    24: "WrCpuRateControl", 25: "WrCalloutStack", 26: "WrKernel",
    27: "WrResource", 28: "WrPushLock", 29: "WrMutex", 30: "WrQuantumEnd",
    31: "WrDispatchInt", 32: "WrPreempted", 33: "WrYieldExecution",
    34: "WrFastMutex", 35: "WrGuardedMutex", 36: "WrRundown",
}


def _query(class_id: int) -> tuple[ctypes.Array, int]:
    """Generic NtQuerySystemInformation call; returns (buffer, bytes actually used)."""
    size = 1 << 20
    while True:
        buf = ctypes.create_string_buffer(size)
        needed = ctypes.c_uint()
        ret = _ntdll.NtQuerySystemInformation(class_id, buf, size, ctypes.byref(needed))
        if ret == 0xC0000004:   # STATUS_INFO_LENGTH_MISMATCH → double and retry
            size *= 2
            if size > (1 << 27):   # defensive 128MB cap
                raise MoslabError("procs_snapshot_failed", "Snapshot buffer exceeds the cap")
            continue
        if ret != 0:
            raise MoslabError("nt_status", "NtQuerySystemInformation failed",
                              {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
        return buf, needed.value


def _locate_threads(buf, offset: int, size: int, pid: int, nthreads: int):
    """Locate the thread-array start inside an entry (the entry tail holds a
    variable-length name string, so it cannot be back-derived from
    NextEntryOffset).

    Basis: each thread record's ClientId.ProcessId (record +0x28) is the
    pid of this entry; N threads → the pid qword repeats N times after the
    header with stride 0x50. Scan for qword hits of the pid and find a run
    of hits with stride 0x50 and length exactly N. Single-thread entries
    (N=1) have no stride to verify; take the first hit as an honest
    fallback."""
    if nthreads <= 0 or pid <= 0:
        return None
    head = ctypes.sizeof(_SYSTEM_PROCESS_INFORMATION)
    raw = buf.raw[offset:offset + size]
    pat = int(pid).to_bytes(8, "little")
    hits = []
    pos = 0
    while True:
        i = raw.find(pat, pos)
        if i < 0:
            break
        if i >= head:
            hits.append(i)
        pos = i + 1
    if nthreads == 1:
        return hits[0] - 0x28 if hits else None
    for i in range(len(hits) - nthreads + 1):
        if all(hits[i + k] - hits[i] == 0x50 * k for k in range(nthreads)):
            return hits[i] - 0x28
    return None


def _snapshot_raw() -> list[dict]:
    """SystemProcessInformation full snapshot → raw dict list (processes + embedded threads)."""
    buf, used = _query(_SystemProcessInformation)
    stride = ctypes.sizeof(_SYSTEM_THREAD_INFORMATION)   # 0x50, verified identical on Win10/11
    items = []
    offset = 0
    while offset < used:
        p = ctypes.cast(ctypes.byref(buf, offset), ctypes.POINTER(_SYSTEM_PROCESS_INFORMATION)).contents
        # process name: kernel-supplied pointer + Length bytes (no NUL guarantee), sliced manually
        name = ""
        if p.ImageName.Buffer and p.ImageName.Length:
            name = ctypes.wstring_at(p.ImageName.Buffer, p.ImageName.Length // 2)
        pid = p.UniqueProcessId or 0
        nthreads = p.NumberOfThreads
        # entry size: NextEntryOffset; the last entry (next=0) falls back to the remaining buffer size
        entry_size = p.NextEntryOffset or (used - offset)
        tbase = _locate_threads(buf, offset, entry_size, pid, nthreads)
        # tail fields such as working set are derived backwards from the thread-array start (tail right-aligned, works on Win10/11):
        # PeakWS = tbase-0x78, WS = tbase-0x70
        peak_ws = ws = 0
        if tbase:
            peak_ws = ctypes.cast(ctypes.byref(buf, offset + tbase - 0x78),
                                  ctypes.POINTER(ctypes.c_uint64)).contents.value
            ws = ctypes.cast(ctypes.byref(buf, offset + tbase - 0x70),
                             ctypes.POINTER(ctypes.c_uint64)).contents.value
        tarr = ctypes.cast(ctypes.byref(buf, offset + tbase),
                           ctypes.POINTER(_SYSTEM_THREAD_INFORMATION)) if tbase else None
        threads = []
        for i in range(nthreads if tarr else 0):
            t = tarr[i]
            threads.append({
                "tid": t.ClientId.ThreadId or 0,
                "state": t.ThreadState,
                "waitReason": t.WaitReason if t.ThreadState == 5 else None,
                "priority": t.Priority,
                "basePriority": t.BasePriority,
                "contextSwitches": t.ContextSwitches,
                "startAddress": f"0x{t.StartAddress or 0:X}",
                "kernelTime": round(t.KernelTime / _HUNDRED_NS, 3),
                "userTime": round(t.UserTime / _HUNDRED_NS, 3),
                "waitTime": t.WaitTime,
                "createTime": round(t.CreateTime / _HUNDRED_NS, 3),
            })
        items.append({
            "pid": pid,
            "ppid": p.InheritedFromUniqueProcessId or 0,
            "name": name or "(system)",
            "session": p.SessionId,
            "handles": p.HandleCount,
            "threadsCount": nthreads,
            "basePriority": p.BasePriority,
            "peakWorkingSet": peak_ws,
            "workingSet": ws,
            "kernelTime": round(p.KernelTime / _HUNDRED_NS, 3),
            "userTime": round(p.UserTime / _HUNDRED_NS, 3),
            "createTime": round(p.CreateTime / _HUNDRED_NS, 3),
            "_threads": threads,
        })
        if not p.NextEntryOffset:
            break
        offset += p.NextEntryOffset
    return items


def snapshot() -> dict:
    """Fast tier: process list (no threads, milliseconds; the frontend builds the tree from ppid)."""
    items = _snapshot_raw()
    out = []
    for it in items:
        out.append({k: v for k, v in it.items() if not k.startswith("_")})
    return {"items": out, "self": os.getpid()}


_THREAD_QUERY_INFORMATION = 0x0040
_ThreadQuerySetWin32StartAddress = 9


def _thread_start(tid: int):
    """Thread Win32 start address (SystemProcessInformation always returns 0
    on the local Win11 — security hardening masks that field — so it must be
    fetched per thread via NtQueryInformationThread).
    Returns None for threads that cannot be opened (honest fallback)."""
    h = _k32.OpenThread(_THREAD_QUERY_INFORMATION, False, tid)
    if not h:
        return None
    try:
        addr = ctypes.c_void_p()
        ret = _ntdll.NtQueryInformationThread(
            h, _ThreadQuerySetWin32StartAddress, ctypes.byref(addr),
            ctypes.sizeof(addr), None)
        return f"0x{addr.value or 0:X}" if ret == 0 else None
    finally:
        _k32.CloseHandle(h)


def threads(pid: int) -> dict:
    """Deep tier: thread details for a process + start-address module attribution (called only for a selected process).

    Module attribution: open the target process with QUERY_LIMITED|VM_READ,
    build a module range table via EnumProcessModulesEx (reusing
    addrspace._module_map), and attribute a start address to whichever
    module contains it as module+offset; for processes whose VM_READ cannot
    be opened the attribution column is left empty (honest fallback).
    """
    raw = _snapshot_raw()
    hit = next((it for it in raw if it["pid"] == pid), None)
    if hit is None:
        raise NotFoundError("proc_not_found", f"Process {pid} does not exist (may have exited)")

    mods = {}
    path = ""
    h = addrspace._open(pid, addrspace.PROCESS_VM_READ)
    if h:
        try:
            mods = addrspace._module_map(h)   # base -> {name, path}
            buf = ctypes.create_unicode_buffer(1024)
            n = wt.DWORD(1024)
            if _k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
                path = buf.value
        finally:
            addrspace._close(h)

    mod_ranges = sorted((base, v["name"]) for base, v in mods.items())

    def attribute(addr_str: str) -> dict:
        addr = int(addr_str, 16)
        if not addr:
            return {}
        idx = bisect.bisect_right([b for b, _ in mod_ranges], addr) - 1
        if idx < 0:
            return {}
        base, name = mod_ranges[idx]
        return {"module": name, "base": f"0x{base:X}", "offset": f"0x{addr - base:X}"}

    tlist = []
    for t in hit["_threads"]:
        start = _thread_start(t["tid"]) or t["startAddress"]
        tlist.append({**t, "startAddress": start, **attribute(start)})
    return {
        "pid": pid,
        "name": hit["name"],
        "path": path,
        "basePriority": hit["basePriority"],
        "handles": hit["handles"],
        "workingSet": hit["workingSet"],
        "threads": tlist,
    }


def image_info(pid: int) -> dict:
    """On demand: quick inspection of the process image file (path + os.stat metadata).

    Inspection is a user single-click action; only one process is queried
    (milliseconds) and it is never batched into the fast tier. Processes
    that cannot be opened (protected system processes) honestly leave path
    empty; if the file was deleted only the path is returned.
    """
    path = ""
    h = addrspace._open(pid)
    if h:
        try:
            buf = ctypes.create_unicode_buffer(1024)
            n = wt.DWORD(1024)
            if _k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
                path = buf.value
        finally:
            addrspace._close(h)
    info = {"pid": pid, "path": path or None}
    if path:
        try:
            st = os.stat(path)
            info["size"] = st.st_size
            info["created"] = st.st_ctime
            info["modified"] = st.st_mtime
        except OSError:
            pass
    return info
