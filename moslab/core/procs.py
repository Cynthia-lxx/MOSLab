# -*- coding: utf-8 -*-
"""进程与线程版块的 NT 快照层（2026-12-08 实装）。

全部只读：数据源 = NtQuerySystemInformation(SystemProcessInformation)，
不开任何目标进程句柄即可拿到进程（PID/PPID/会话/时间/工作集/句柄数）与
线程（TID/状态/等待原因/优先级/上下文切换/起始地址）全量快照。

两级探测纪律（用户算力调度原则）：
- 快层 snapshot()：毫秒级，进程列表页挂载/自动刷新可自动调用；
- 深层 threads()：选中进程才调用，起始地址做模块归属
  （复用 addrspace 的 OpenProcess(QUERY_LIMITED|VM_READ) + EnumProcessModulesEx）。

布局：头部（到 SessionId）与线程记录（0x50）各 Windows 版本一致；中段在
Win11 24H2+ 多 3 个 8 字节字段致尾部漂移（实测 PageDirectoryBase 在 0x70、
线程数组起于 0x100 而非经典的 0xE8），故线程数组起点由 NextEntryOffset
动态推导（NextEntryOffset - 0x50×线程数），工作集等尾部字段从线程起点
倒推读取。ImageName.Buffer 无 NUL 保证，按 Length 用 wstring_at 手动切。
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
_HUNDRED_NS = 1e7   # FILETIME：100ns 单位每秒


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
    """只定义到 SessionId 的头部（各 Windows 版本一致）。

    头部之后的字段偏移随版本漂移（本机 Win11 24H2+ 在 PageDirectoryBase
    一带比经典布局多 3 个 8 字节字段：实测 PageDirectoryBase 在 0x70 且
    线程数组起于 0x100 而非经典的 0xE8），因此工作集等尾部字段一律用
    「线程数组起点倒推」的动态偏移读取，不写死布局。"""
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
    """NtQuerySystemInformation 通用调用，返回 (缓冲区, 实际使用字节数)。"""
    size = 1 << 20
    while True:
        buf = ctypes.create_string_buffer(size)
        needed = ctypes.c_uint()
        ret = _ntdll.NtQuerySystemInformation(class_id, buf, size, ctypes.byref(needed))
        if ret == 0xC0000004:   # STATUS_INFO_LENGTH_MISMATCH → 加倍重试
            size *= 2
            if size > (1 << 27):   # 128MB 上限防御
                raise MoslabError("procs_snapshot_failed", "快照缓冲区超出上限")
            continue
        if ret != 0:
            raise MoslabError("nt_status", "NtQuerySystemInformation failed",
                              {"status": f"0x{ret & 0xFFFFFFFF:08X}"})
        return buf, needed.value


def _locate_threads(buf, offset: int, size: int, pid: int, nthreads: int):
    """在条目内定位线程数组起点（条目尾部含变长的名字字符串，无法用
    NextEntryOffset 反推）。

    定位依据：每条线程记录的 ClientId.ProcessId（记录内 +0x28）都是本条目
    的 pid，N 条线程 → pid 的 qword 在头部之后重复出现 N 次、步长 0x50。
    扫描 pid 的 qword 命中并找一段步长 0x50、长度恰为 N 的命中段。
    单线程条目（N=1）无步长可验，取首个命中诚实降级。"""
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
    """SystemProcessInformation 全量快照 → 原始 dict 列表（进程+内嵌线程）。"""
    buf, used = _query(_SystemProcessInformation)
    stride = ctypes.sizeof(_SYSTEM_THREAD_INFORMATION)   # 0x50，Win10/11 实测一致
    items = []
    offset = 0
    while offset < used:
        p = ctypes.cast(ctypes.byref(buf, offset), ctypes.POINTER(_SYSTEM_PROCESS_INFORMATION)).contents
        # 进程名：内核给的指针 + Length 字节（无 NUL 保证），手动切
        name = ""
        if p.ImageName.Buffer and p.ImageName.Length:
            name = ctypes.wstring_at(p.ImageName.Buffer, p.ImageName.Length // 2)
        pid = p.UniqueProcessId or 0
        nthreads = p.NumberOfThreads
        # 条目大小：NextEntryOffset；末条目（next=0）用缓冲区剩余量兜底
        entry_size = p.NextEntryOffset or (used - offset)
        tbase = _locate_threads(buf, offset, entry_size, pid, nthreads)
        # 工作集等尾部字段从线程数组起点倒推（尾部右对齐，Win10/11 通吃）：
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
    """快层：进程列表（不含线程，毫秒级；树由前端按 ppid 自建）。"""
    items = _snapshot_raw()
    out = []
    for it in items:
        out.append({k: v for k, v in it.items() if not k.startswith("_")})
    return {"items": out, "self": os.getpid()}


_THREAD_QUERY_INFORMATION = 0x0040
_ThreadQuerySetWin32StartAddress = 9


def _thread_start(tid: int):
    """线程 Win32 起始地址（SystemProcessInformation 在本机 Win11 上恒回 0，
    安全加固屏蔽了该字段，须逐线程经 NtQueryInformationThread 取）。
    打不开的线程返回 None（诚实降级）。"""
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
    """深层：指定进程的线程详情 + 起始地址模块归属（选中进程才调用）。

    模块归属：打开目标进程 QUERY_LIMITED|VM_READ，EnumProcessModulesEx
    建模块区间表（复用 addrspace._module_map），起始地址落入哪个模块即
    归属 module+offset；打不开 VM_READ 的进程归属列留空（诚实降级）。
    """
    raw = _snapshot_raw()
    hit = next((it for it in raw if it["pid"] == pid), None)
    if hit is None:
        raise NotFoundError("proc_not_found", f"进程 {pid} 不存在（可能已退出）")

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
    """按需：进程映像文件的快速检视（路径 + os.stat 元数据）。

    检视是用户单点行为，只查单个进程（毫秒级），绝不放进快层批量做。
    打不开的进程（受保护系统进程）path 诚实留空；文件已删除则只有路径。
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
