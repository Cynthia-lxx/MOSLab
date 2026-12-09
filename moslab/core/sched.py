# -*- coding: utf-8 -*-
"""调度版块（MOS 2.4）core 层：本机调度底座 + 优先级实验台 + 全系统调度差分。

三层结构（与 syncobjects 版块同构）：
- 本机调度底座（快层，自动加载）：核拓扑 + NtQuerySystemInformation(
  SystemProcessorPerformanceInformation=8) 每核时间差分得占用率（毫秒级，
  本机 Win11 24H2 对该类要求精确长度：每核 48 字节，总长 = 核数×48）。
- 优先级实验台（读写，仅限本服务进程）：PriorityClass 六档、动态提升开关、
  AffinityMask 每核勾选、单线程相对优先级 —— 全部真调内核并读回。
- 全系统调度差分（深扫，手动触发 + 缓存）：两次进程快照差分各线程
  Kernel/User 时间，输出窗口内真正被调度运行的线程排行 —— 「谁在竞争 CPU」
  的实况维度，与 processes 版块的静态枚举互补不重复。

安全边界：写操作只作用于本服务进程（GetProcessAffinityMask 的系统掩码
约束亲和性合法值）；远进程数据只读、不含任何跨进程写原语。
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

# ---- 原型声明（64 位句柄安全范式） ----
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

# PriorityClass：key（前端/接口词） ↔ 原生值
PRIORITY_CLASSES = {
    "idle": 0x40,
    "below_normal": 0x4000,
    "normal": 0x20,
    "above_normal": 0x8000,
    "high": 0x80,
    "realtime": 0x100,
}
_VALUE_CLASS = {v: k for k, v in PRIORITY_CLASSES.items()}

# 单线程相对优先级可设档（THREAD_BASE_PRIORITY 语义范围）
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


# ================= 本机调度底座（快层） =================

_core_baseline: list | None = None


def _per_core_times() -> list[tuple[int, int, int]]:
    """每核 (Idle, Kernel, User) 100ns 计数。本机对该类要求精确长度：
    总长 = 核数×48（每核 6 个 QWORD：Idle/Kernel/User/Dpc/Interrupt/Reserved）。"""
    nproc = _system_info()["nproc"]
    n = nproc * 48
    buf = ctypes.create_string_buffer(n)
    ret = wt.ULONG()
    st = _nt.NtQuerySystemInformation(8, buf, n, ctypes.byref(ret))
    if st:
        raise NtStatusError(st, "NtQuerySystemInformation", "每核时间查询失败")
    stride = ret.value // nproc
    raw = buf.raw
    out = []
    for i in range(nproc):
        base = i * stride
        out.append(tuple(int.from_bytes(raw[base + k * 8: base + k * 8 + 8], "little", signed=True)
                         for k in range(3)))
    return out


def topology() -> dict:
    """快层：核拓扑 + 每核占用率。首次调用无基线（busy=None），调用即建立基线。"""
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


# ================= 优先级实验台（仅本进程） =================

def self_state() -> dict:
    """本服务进程调度状态：class / boost / affinity / 各线程相对优先级。"""
    cur = _k32.GetCurrentProcess()
    cls = _k32.GetPriorityClass(cur)
    boost = wt.BOOL()
    _k32.GetProcessPriorityBoost(cur, ctypes.byref(boost))
    proc_mask = ctypes.c_size_t()
    sys_mask = ctypes.c_size_t()
    _k32.GetProcessAffinityMask(cur, ctypes.byref(proc_mask), ctypes.byref(sys_mask))
    me = os.getpid()
    threads = []
    for t in _own_threads(me):
        h = _k32.OpenThread(THREAD_QUERY_INFORMATION, False, t["tid"])
        rel = _k32.GetThreadPriority(h) if h else None
        if h:
            _k32.CloseHandle(h)
        threads.append({**t, "relPriority": rel})
    return {
        "pid": me,
        "priorityClass": _VALUE_CLASS.get(cls, f"0x{cls:X}"),
        "boostDisabled": bool(boost.value),
        "affinity": proc_mask.value,
        "systemMask": sys_mask.value,
        "threads": threads,
    }


def _own_threads(pid: int) -> list[dict]:
    """本进程线程（tid/内核 KPRIORITY），复用 procs 快照，不重复实现。"""
    from moslab.core import procs as procs_core
    for it in procs_core._snapshot_raw():
        if it["pid"] == pid:
            return [{"tid": t["tid"], "priority": t["priority"],
                     "basePriority": t["basePriority"]} for t in it["_threads"]]
    return []


def self_op(target: str, op: str, value, key: int | None = None) -> dict:
    """实验台操作（写自身）：返回最新 self_state。

    target=proc：op ∈ class(key) / boost(bool) / affinity(mask int)
    target=thread：op=priority（value=相对档 -7..7，key=tid）
    """
    cur = _k32.GetCurrentProcess()
    if target == "proc":
        if op == "class":
            if value not in PRIORITY_CLASSES:
                raise NotFoundError(f"未知优先级类 {value}")
            if not _k32.SetPriorityClass(cur, PRIORITY_CLASSES[value]):
                raise NtStatusError(0, "SetPriorityClass", "优先级类设置失败")
        elif op == "boost":
            # value = 期望的 boostDisabled 状态（与 self_state 字段同名，无歧义）
            if not _k32.SetProcessPriorityBoost(cur, bool(value)):
                raise NtStatusError(0, "SetProcessPriorityBoost", "动态提升设置失败")
        elif op == "affinity":
            mask = int(value)
            info = _system_info()
            if mask <= 0 or mask & ~info["mask"]:
                raise NotFoundError("亲和性掩码超出系统核集")
            if mask & (mask - 1) == 0:
                raise NotFoundError("至少保留两个核")
            if not _k32.SetProcessAffinityMask(cur, mask):
                raise NtStatusError(0, "SetProcessAffinityMask", "亲和性设置失败")
        else:
            raise NotFoundError(f"未知操作 {op}")
    elif target == "thread":
        tid = int(key)
        level = int(value)
        if not (THREAD_PRIORITY_MIN <= level <= THREAD_PRIORITY_MAX):
            raise NotFoundError(f"相对优先级 {level} 超出 {-7}~+7")
        if not any(t["tid"] == tid for t in _own_threads(os.getpid())):
            raise NotFoundError(f"线程 {tid} 不属于本进程")
        h = _k32.OpenThread(THREAD_QUERY_INFORMATION | THREAD_SET_INFORMATION, False, tid)
        if not h:
            raise NotFoundError(f"线程 {tid} 无法打开")
        try:
            if not _k32.SetThreadPriority(h, level):
                raise NtStatusError(0, "SetThreadPriority", "线程优先级设置失败")
        finally:
            _k32.CloseHandle(h)
    else:
        raise NotFoundError(f"未知目标 {target}")
    return self_state()


# ================= 全系统调度差分（深扫） =================

_SCAN_TTL = 2.0            # 防连点
_scan_cache: dict = {"at": 0.0, "agg": None}


def snapshot(window: float = 1.0, force: bool = False) -> dict:
    """深扫（手动触发）：窗口内各线程 CPU 时间差分排行。

    请求内两次快照间隔 window 秒（诚实标注窗口）；TTL 防连点。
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
