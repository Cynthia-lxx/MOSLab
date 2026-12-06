"""Syscalls 功能核心：ntdll 导出普查 + 只读白名单调用。

三层结构的教学落点：
  应用 → Win32 API（kernel32 等，文档化） → Native API（ntdll!Nt*，未文档化） → syscall 指令 → ntoskrnl
本模块提供两件事：
  1) export_census()：用 PE 导出表直接解析本机 ntdll.dll，实时枚举/分类全部导出符号；
  2) catalog()/invoke()：一组**只读白名单**系统调用的结构化调用与结果渲染。
    静态白名单在本进程内执行（与 NTLab 试验台同策略）；不支持任意 Nt* 调用，
    拒绝名单外名称（not_whitelisted）。

所有 ctypes 调用均为只读查询或显式标注的轻副作用（NtDelayExecution）。
"""

from __future__ import annotations

import ctypes
import os
import time
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable

from moslab.core.errors import MoslabError, NotFoundError
from moslab.core.pe import parser as pe_parser


def _ntdll_path() -> Path:
    root = os.environ.get("SystemRoot", r"C:\Windows")
    return Path(root) / "System32" / "ntdll.dll"


# ---------------------------------------------------------------- 导出普查

def _category_of(name: str) -> str:
    """ntdll 导出符号分类（教学口径）。"""
    if name.startswith(("NtUser", "NtGdi")):
        return "win32k"      # win32k 转发（win32u.dll），不走 ntoskrnl 的系统调用表
    if name.startswith("Zw"):
        return "zw"          # 内核态语义包装（用户态与 Nt* 等价）
    if name.startswith("Nt"):
        return "nt"          # Native API：真正的系统调用包装
    if name.startswith("Rtl"):
        return "rtl"
    if name.startswith("Ldr"):
        return "ldr"
    return "other"


_CATEGORIES = ["nt", "zw", "win32k", "rtl", "ldr", "other"]


def export_census(search: str | None = None, category: str | None = None,
                  offset: int = 0, limit: int = 400) -> dict[str, Any]:
    """解析本机 ntdll.dll 导出表，按类别统计并返回过滤后的条目。"""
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
        if search and search.lower() not in name.lower():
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


# ---------------------------------------------------------------- 白名单目录

_CATALOG: list[dict[str, Any]] = [
    {
        "name": "NtQuerySystemInformation",
        "layer": "nt", "category": "system",
        "info_class": "SystemBasicInformation (0)",
        "desc": "查询系统基础信息：页大小、物理页数、用户态地址范围、处理器数。",
        "equiv": "GlobalMemoryStatusEx / GetSystemInfo",
        "unix": "sysconf(3)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtQueryInformationProcess",
        "layer": "nt", "category": "process",
        "info_class": "ProcessBasicInformation (0)",
        "desc": "查询自身进程基本信息：唯一 PID、父进程 PID、PEB 基址、优先级。",
        "equiv": "GetCurrentProcessId / GetParentProcessId",
        "unix": "getpid(2) / getppid(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtQueryPerformanceCounter",
        "layer": "nt", "category": "system",
        "info_class": "-",
        "desc": "高精度性能计数器：当前计数值与频率（每秒 tick 数）。",
        "equiv": "QueryPerformanceCounter",
        "unix": "clock_gettime(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtGetCurrentProcessorNumber",
        "layer": "nt", "category": "system",
        "info_class": "-",
        "desc": "返回调用线程当前运行在哪个逻辑处理器上。",
        "equiv": "GetCurrentProcessorNumber",
        "unix": "sched_getcpu(3)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "NtDelayExecution",
        "layer": "nt", "category": "misc",
        "info_class": "-",
        "desc": "线程睡眠（相对超时，负数 LARGE_INTEGER 表示相对时间）。唯一的非只读演示，只挂起自己。",
        "equiv": "Sleep / SleepEx",
        "unix": "nanosleep(2)",
        "risk": "effect",
        "args": [{"key": "ms", "label": "毫秒 (1-2000)", "type": "int", "default": 100, "min": 1, "max": 2000}],
    },
    {
        "name": "GetCurrentProcessId",
        "layer": "win32", "category": "process",
        "info_class": "-",
        "desc": "Win32 层取当前进程 PID（内部同样经由 ntdll，返回与 NtQueryInformationProcess 一致）。",
        "equiv": "NtQueryInformationProcess(ProcessBasicInformation)",
        "unix": "getpid(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GetSystemTime",
        "layer": "win32", "category": "system",
        "info_class": "-",
        "desc": "Win32 层取 UTC 系统时间（SYSTEMTIME 结构：年/月/日/时/分/秒/毫秒）。",
        "equiv": "NtQuerySystemTime",
        "unix": "gettimeofday(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GlobalMemoryStatusEx",
        "layer": "win32", "category": "memory",
        "info_class": "-",
        "desc": "Win32 层查询系统内存：物理内存总量/可用、虚拟内存总量/可用。",
        "equiv": "NtQuerySystemInformation(SystemBasicInformation) 补集",
        "unix": "sysinfo(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "QueryPerformanceCounter",
        "layer": "win32", "category": "system",
        "info_class": "-",
        "desc": "Win32 层高精度计数器——与 NtQueryPerformanceCounter 同源不同层，可对比调用开销。",
        "equiv": "NtQueryPerformanceCounter",
        "unix": "clock_gettime(2)",
        "risk": "read-only",
        "args": [],
    },
    {
        "name": "GetComputerNameW",
        "layer": "win32", "category": "misc",
        "info_class": "-",
        "desc": "Win32 层取 NetBIOS 计算机名（演示输出缓冲区 + 长度指针的 Win32 惯例）。",
        "equiv": "-",
        "unix": "gethostname(2)",
        "risk": "read-only",
        "args": [],
    },
]

_BY_NAME = {c["name"]: c for c in _CATALOG}


def catalog() -> dict[str, Any]:
    return {"items": _CATALOG, "total": len(_CATALOG)}


# ---------------------------------------------------------------- 调用实现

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
        raise MoslabError("bad_param", "ms 超出范围 1-2000")
    delay = ctypes.c_longlong(-ms * 10)   # 负数 = 相对时间，单位 100ns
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
    """执行白名单内的调用；名单外一律拒绝。"""
    meta = _BY_NAME.get(name)
    if meta is None:
        raise MoslabError("not_whitelisted", f"{name} 不在只读白名单内")
    handler = _HANDLERS.get(name)
    if handler is None:
        raise MoslabError("not_whitelisted", f"{name} 无调用实现")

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
