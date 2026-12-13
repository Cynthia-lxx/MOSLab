"""Syscalls feature core: ntdll export census + read-only whitelisted invocation.

The pedagogical landing point of the three-layer structure:
  app → Win32 API (kernel32 etc., documented) → Native API (ntdll!Nt*,
  undocumented) → syscall instruction → ntoskrnl
This module provides two things:
  1) export_census(): parses the local ntdll.dll directly via its PE export
     table, enumerating/classifying all exported symbols live;
  2) catalog()/invoke(): structured invocation and result rendering for a
     **read-only whitelist** of system calls. The static whitelist runs in
     this process (same policy as the NTLab workbench); arbitrary Nt* calls
     are not supported, and names outside the list are rejected
     (not_whitelisted).

All ctypes calls are read-only queries or explicitly flagged light side
effects (NtDelayExecution).
"""

from __future__ import annotations

import ctypes
import os
import re
import time
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable

from moslab.core.errors import MoslabError, NotFoundError
from moslab.core.pe import parser as pe_parser


def _ntdll_path() -> Path:
    root = os.environ.get("SystemRoot", r"C:\Windows")
    return Path(root) / "System32" / "ntdll.dll"


# ---------------------------------------------------------------- export census

def _category_of(name: str) -> str:
    """ntdll export symbol classification (teaching-oriented)."""
    if name.startswith(("NtUser", "NtGdi")):
        return "win32k"      # win32k forwarding (win32u.dll), bypasses ntoskrnl's syscall table
    if name.startswith("Zw"):
        return "zw"          # kernel-mode semantic wrapper (user-mode equivalent of Nt*)
    if name.startswith("Nt"):
        return "nt"          # Native API: the real syscall wrappers
    if name.startswith("Rtl"):
        return "rtl"
    if name.startswith("Ldr"):
        return "ldr"
    return "other"


_CATEGORIES = ["nt", "zw", "win32k", "rtl", "ldr", "other"]


def _search_hit(search: str, name: str) -> bool:
    """Regex when the term compiles (case-insensitive), substring otherwise."""
    try:
        return re.search(search, name, re.IGNORECASE) is not None
    except re.error:
        return search.lower() in name.lower()


def export_census(search: str | None = None, category: str | None = None,
                  offset: int = 0, limit: int = 400) -> dict[str, Any]:
    """Parse the local ntdll.dll export table, tally by category, and return filtered entries."""
    path = _ntdll_path()
    if not path.is_file():
        raise NotFoundError(f"ntdll.dll not found at {path}")
    data = pe_parser.exports(str(path), offset=0, limit=1_000_000)
    items = data["items"]

    counts: dict[str, int] = {c: 0 for c in _CATEGORIES}
    tagged: list[dict[str, Any]] = []
    for it in items:
        name = it.get("name") or ""
        cat = _category_of(name)
        counts[cat] = counts.get(cat, 0) + 1
        if search and not _search_hit(search, name):
            continue
        if category and category != cat:
            continue
        tagged.append({
            "name": name,
            "category": cat,
            "ordinal": it["ordinal"],
            "rva": f"0x{it['rva']:X}",
            "forwarder": it.get("forwarder"),
        })

    return {
        "dll": str(path),
        "dll_name": data.get("dll_name"),
        "total_exports": data["total"],
        "counts": counts,
        "matched": len(tagged),
        "offset": offset,
        "limit": limit,
        "items": tagged[offset:offset + limit],
    }


# ---------------------------------------------------------------- whitelist catalog

_CATALOG: list[dict[str, Any]] = [
    {
        "name": "NtQuerySystemInformation",
        "layer": "nt", "category": "system",
        "info_class": "SystemBasicInformation (0)",
        "desc": "查询系统基础信息（页大小、物理页数、用户态地址范围、处理器数量）。",
        "equiv": "GlobalMemoryStatusEx / GetSystemInfo",
        "unix": "sysconf(3)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtQueryInformationProcess",
        "layer": "nt", "category": "process",
        "info_class": "ProcessBasicInformation (0)",
        "desc": "查询当前进程的基本信息（PID、父进程 PID、PEB 基址、优先级）。",
        "equiv": "GetCurrentProcessId",
        "unix": "getpid(2) / getppid(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtQueryPerformanceCounter",
        "layer": "nt", "category": "system",
        "info_class": "-",
        "desc": "读取高精度性能计数器的当前值与频率。",
        "equiv": "QueryPerformanceCounter",
        "unix": "clock_gettime(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtGetCurrentProcessorNumber",
        "layer": "nt", "category": "system",
        "info_class": "-",
        "desc": "返回调用线程当前所在的逻辑处理器编号。",
        "equiv": "GetCurrentProcessorNumber",
        "unix": "sched_getcpu(3)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtDelayExecution",
        "layer": "nt", "category": "misc",
        "info_class": "-",
        "desc": "使当前线程睡眠指定时长（负数 LARGE_INTEGER 表示相对超时）。",
        "equiv": "Sleep / SleepEx",
        "unix": "nanosleep(2)",
        "risk": "effect",
        "args": [{"key": "ms", "label": "毫秒 (1-2000)", "type": "int", "default": 100, "min": 1, "max": 2000}],
    },
    {
        "name": "GetCurrentProcessId",
        "layer": "win32", "category": "process",
        "info_class": "-",
        "desc": "取当前进程 PID。",
        "equiv": "NtQueryInformationProcess(ProcessBasicInformation)",
        "unix": "getpid(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GetSystemTime",
        "layer": "win32", "category": "system",
        "info_class": "-",
        "desc": "取 UTC 系统时间（SYSTEMTIME 结构）。",
        "equiv": "NtQuerySystemTime",
        "unix": "gettimeofday(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GlobalMemoryStatusEx",
        "layer": "win32", "category": "memory",
        "info_class": "-",
        "desc": "查询系统物理内存与虚拟内存的总量和可用量。",
        "equiv": "NtQuerySystemInformation(SystemBasicInformation)",
        "unix": "sysinfo(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "QueryPerformanceCounter",
        "layer": "win32", "category": "system",
        "info_class": "-",
        "desc": "读取高精度性能计数器的当前值与频率。",
        "equiv": "NtQueryPerformanceCounter",
        "unix": "clock_gettime(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GetComputerNameW",
        "layer": "win32", "category": "misc",
        "info_class": "-",
        "desc": "取 NetBIOS 计算机名。",
        "equiv": "-",
        "unix": "gethostname(2)",
        "risk": "read-only",
        "args": [],
    },
]

_BY_NAME = {c["name"]: c for c in _CATALOG}


def catalog() -> dict[str, Any]:
    return {"items": _CATALOG, "total": len(_CATALOG)}


# ---------------------------------------------------------------- call implementations

class _SYSTEM_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("Reserved", ctypes.c_ulong),
        ("TimerResolution", ctypes.c_ulong),
        ("PageSize", ctypes.c_ulong),
        ("NumberOfPhysicalPages", ctypes.c_ulong),
        ("LowestPhysicalPageNumber", ctypes.c_ulong),
        ("HighestPhysicalPageNumber", ctypes.c_ulong),
        ("AllocationGranularity", ctypes.c_ulong),
        ("MinimumUserModeAddress", ctypes.c_size_t),
        ("MaximumUserModeAddress", ctypes.c_size_t),
        ("ActiveProcessorsAffinityMask", ctypes.c_size_t),
        ("NumberOfProcessors", ctypes.c_char),
    ]


class _PROCESS_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("ExitStatus", ctypes.c_long),
        ("PebBaseAddress", ctypes.c_void_p),
        ("AffinityMask", ctypes.c_size_t),
        ("BasePriority", ctypes.c_long),
        ("UniqueProcessId", ctypes.c_size_t),
        ("InheritedFromUniqueProcessId", ctypes.c_size_t),
    ]


class _SYSTEMTIME(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ushort) for n in
                ("wYear", "wMonth", "wDayOfWeek", "wDay", "wHour", "wMinute", "wSecond", "wMilliseconds")]


class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


_ntdll = ctypes.WinDLL("ntdll", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_CURRENT_PROCESS = ctypes.c_void_p(-1)   # NtCurrentProcess()


def _qsi_basic(_args: dict[str, Any] = None) -> dict[str, Any]:
    sbi = _SYSTEM_BASIC_INFORMATION()
    ret = _ntdll.NtQuerySystemInformation(0, ctypes.byref(sbi), ctypes.sizeof(sbi), None)
    if ret != 0:
        raise MoslabError("nt_status", f"NtQuerySystemInformation failed", {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
    return {
        "TimerResolution": f"{sbi.TimerResolution / 10.0:.1f} µs",
        "PageSize": f"{sbi.PageSize} B",
        "NumberOfPhysicalPages": f"{sbi.NumberOfPhysicalPages:,}",
        "PhysicalMemory": f"{sbi.NumberOfPhysicalPages * sbi.PageSize / (1 << 30):.1f} GiB",
        "AllocationGranularity": f"{sbi.AllocationGranularity} B",
        "UserModeAddressRange": f"0x{sbi.MinimumUserModeAddress:X} - 0x{sbi.MaximumUserModeAddress:X}",
        "NumberOfProcessors": sbi.NumberOfProcessors,
    }


def _qip_basic(_args: dict[str, Any] = None) -> dict[str, Any]:
    pbi = _PROCESS_BASIC_INFORMATION()
    ret = _ntdll.NtQueryInformationProcess(_CURRENT_PROCESS, 0, ctypes.byref(pbi), ctypes.sizeof(pbi), None)
    if ret != 0:
        raise MoslabError("nt_status", "NtQueryInformationProcess failed", {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
    return {
        "UniqueProcessId (self)": str(pbi.UniqueProcessId),
        "InheritedFromUniqueProcessId (parent)": str(pbi.InheritedFromUniqueProcessId),
        "PebBaseAddress": f"0x{pbi.PebBaseAddress:X}",
        "BasePriority": pbi.BasePriority,
        "ExitStatus": pbi.ExitStatus,
    }


def _qpc_nt(_args: dict[str, Any] = None) -> dict[str, Any]:
    count = ctypes.c_longlong()
    freq = ctypes.c_longlong()
    ret = _ntdll.NtQueryPerformanceCounter(ctypes.byref(count), ctypes.byref(freq))
    if ret != 0:
        raise MoslabError("nt_status", "NtQueryPerformanceCounter failed", {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
    return {"Counter": str(count.value), "Frequency": f"{freq.value:,} Hz"}


def _cpu_number(_args: dict[str, Any] = None) -> dict[str, Any]:
    n = _ntdll.NtGetCurrentProcessorNumber()
    return {"ProcessorNumber": n}


def _delay(args: dict[str, Any]) -> dict[str, Any]:
    ms = int(args.get("ms", 100))
    if not (1 <= ms <= 2000):
        raise MoslabError("bad_param", "ms out of range 1-2000")
    delay = ctypes.c_longlong(-ms * 10)   # negative = relative time, in 100ns units
    t0 = time.perf_counter_ns()
    ret = _ntdll.NtDelayExecution(False, ctypes.byref(delay))
    elapsed_ms = (time.perf_counter_ns() - t0) / 1e6
    if ret != 0:
        raise MoslabError("nt_status", "NtDelayExecution failed", {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
    return {"Requested": f"{ms} ms", "Elapsed": f"{elapsed_ms:.2f} ms"}


def _getpid(_args: dict[str, Any] = None) -> dict[str, Any]:
    return {"ProcessId": _kernel32.GetCurrentProcessId()}


def _get_system_time(_args: dict[str, Any] = None) -> dict[str, Any]:
    st = _SYSTEMTIME()
    _kernel32.GetSystemTime(ctypes.byref(st))
    return {"UTC": f"{st.wYear:04d}-{st.wMonth:02d}-{st.wDay:02d} "
                   f"{st.wHour:02d}:{st.wMinute:02d}:{st.wSecond:02d}.{st.wMilliseconds:03d}"}


def _global_memory(_args: dict[str, Any] = None) -> dict[str, Any]:
    ms = _MEMORYSTATUSEX()
    ms.dwLength = ctypes.sizeof(ms)
    if not _kernel32.GlobalMemoryStatusEx(ctypes.byref(ms)):
        raise MoslabError("win32_error", "GlobalMemoryStatusEx failed", {"last_error": ctypes.get_last_error()})
    g = 1 << 30
    return {
        "MemoryLoad": f"{ms.dwMemoryLoad}%",
        "Physical": f"{ms.ullAvailPhys / g:.1f} / {ms.ullTotalPhys / g:.1f} GiB",
        "PageFile": f"{ms.ullAvailPageFile / g:.1f} / {ms.ullTotalPageFile / g:.1f} GiB",
        "Virtual": f"{ms.ullAvailVirtual / g:.1f} / {ms.ullTotalVirtual / g:.1f} GiB",
    }


def _qpc_w32(_args: dict[str, Any] = None) -> dict[str, Any]:
    count = ctypes.c_longlong()
    if not _kernel32.QueryPerformanceCounter(ctypes.byref(count)):
        raise MoslabError("win32_error", "QueryPerformanceCounter failed", {"last_error": ctypes.get_last_error()})
    freq = ctypes.c_longlong()
    _kernel32.QueryPerformanceFrequency(ctypes.byref(freq))
    return {"Counter": str(count.value), "Frequency": f"{freq.value:,} Hz"}


def _computer_name(_args: dict[str, Any] = None) -> dict[str, Any]:
    buf = ctypes.create_unicode_buffer(64)
    size = wintypes.DWORD(64)
    if not _kernel32.GetComputerNameW(buf, ctypes.byref(size)):
        raise MoslabError("win32_error", "GetComputerNameW failed", {"last_error": ctypes.get_last_error()})
    return {"ComputerName": buf.value, "Length": size.value}


_HANDLERS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
    "NtQuerySystemInformation": _qsi_basic,
    "NtQueryInformationProcess": _qip_basic,
    "NtQueryPerformanceCounter": _qpc_nt,
    "NtGetCurrentProcessorNumber": _cpu_number,
    "NtDelayExecution": _delay,
    "GetCurrentProcessId": _getpid,
    "GetSystemTime": _get_system_time,
    "GlobalMemoryStatusEx": _global_memory,
    "QueryPerformanceCounter": _qpc_w32,
    "GetComputerNameW": _computer_name,
}


def invoke(name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run a whitelisted call; anything outside the list is rejected."""
    meta = _BY_NAME.get(name)
    if meta is None:
        raise MoslabError("not_whitelisted", f"{name} is not an open call")
    handler = _HANDLERS.get(name)
    if handler is None:
        raise MoslabError("not_whitelisted", f"{name} has no call implementation")

    t0 = time.perf_counter_ns()
    result = handler(args or {})
    elapsed_us = (time.perf_counter_ns() - t0) / 1e3
    return {
        "name": name,
        "layer": meta["layer"],
        "risk": meta["risk"],
        "result": result,
        "elapsed_us": round(elapsed_us, 1),
    }
