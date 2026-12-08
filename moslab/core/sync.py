# -*- coding: utf-8 -*-
"""同步对象版块（MOS 2.3）core 层：实验台 + 系统枚举 + 单句柄检视。

三层结构与 processes 版块同构：
- 实验台（快层，自动加载）：服务进程内自建的命名同步对象（互斥体/信号量/
  自动·手动重置事件），可实时操纵（acquire/release/set/reset/wait）并经
  NtQuery* 读回内核状态——副作用仅限本进程，不触碰用户进程。
- 系统枚举（深扫，手动触发 + 缓存）：SystemExtendedHandleInformation(64)
  全系统句柄表扫描（实测 ~30ms/17 万句柄），类型索引经样本句柄复制 +
  NtQueryObject(ObjectTypeInformation) 动态解析（类型索引跨系统/跨重启
  随机化，绝不写死），过滤同步对象类型聚合到进程。
- 单句柄检视（深层，点击才调用）：复制目标句柄到本进程后
  NtQueryObject(ObjectNameInformation) 取对象名（带超时线程防挂死，
  File/Key/ALPC 等类型的历史挂死教训）+ 类型特定 NtQuery* 状态。

安全边界：远进程只以 PROCESS_DUP_HANDLE 打开（仅复制句柄），不 VM_READ、
不写任何目标状态；实验台操作只作用于本进程自建对象。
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

# ---- 原型声明（64 位句柄安全，procs.py 范式） ----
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


# ================= 实验台（快层） =================

class _MUTANT_BASIC(ctypes.Structure):
    # 实测布局（Win11 24H2，须精确 8 字节）：LONG CurrentCount @0
    # （未持有=1，每 acquire 递减：0=本线程持有 1 层，负=递归深度），
    # BOOLEAN OwnedByCaller @4，BOOLEAN Abandoned @5
    _fields_ = [("CurrentCount", ctypes.c_long),
                ("OwnedByCaller", wt.BYTE), ("Abandoned", wt.BYTE)]


class _SEMAPHORE_BASIC(ctypes.Structure):
    _fields_ = [("CurrentCount", ctypes.c_long), ("MaximumCount", ctypes.c_long)]


class _EVENT_BASIC(ctypes.Structure):
    _fields_ = [("Type", ctypes.c_long), ("State", ctypes.c_long)]   # Type: 0=Notification(手动), 1=Synchronization(自动)


class _TIMER_BASIC(ctypes.Structure):
    _fields_ = [("RemainingTime", ctypes.c_longlong), ("State", ctypes.c_long)]


# key → (kind, factory)。命名对象：重复调用返回既有句柄（实验台状态跨请求持续）。
_LAB_DEFS = {
    "mutex": ("Mutant", lambda: _k32.CreateMutexW(None, False, "Local\\MOSLabLabMutex")),
    "semaphore": ("Semaphore", lambda: _k32.CreateSemaphoreW(None, 2, 5, "Local\\MOSLabLabSemaphore")),
    "event-auto": ("Event", lambda: _k32.CreateEventW(None, False, False, "Local\\MOSLabLabEventAuto")),
    "event-manual": ("Event", lambda: _k32.CreateEventW(None, True, True, "Local\\MOSLabLabEventManual")),
}
_LAB_HANDLES: dict[str, int] = {}

_LAB_DESCS = {
    "mutex": "互斥体 Local\\MOSLabLabMutex：同一时刻至多一个持有者",
    "semaphore": "信号量 Local\\MOSLabLabSemaphore：计数 [0,5]，初始 2",
    "event-auto": "自动重置事件 Local\\MOSLabLabEventAuto：唤醒单个等待者后自动复位",
    "event-manual": "手动重置事件 Local\\MOSLabLabEventManual：保持 signaled 直至手动复位",
}


def _lab_handle(key: str) -> int:
    h = _LAB_HANDLES.get(key)
    if h:
        return h
    kind, factory = _LAB_DEFS[key]
    h = factory()
    if not h:
        raise NtStatusError(0, "Create*", f"创建实验台对象失败: {key}")
    _LAB_HANDLES[key] = h
    return h


def _query_state(kind: str, h: int) -> dict:
    """类型特定内核状态（NtQuery*，Microsecond 级）。"""
    if kind == "Mutant":
        s = _MUTANT_BASIC()
        st = _nt.NtQueryMutant(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryMutant", "查询互斥体状态失败")
        return {"available": s.CurrentCount, "ownedByCaller": bool(s.OwnedByCaller),
                "abandoned": bool(s.Abandoned)}
    if kind == "Semaphore":
        s = _SEMAPHORE_BASIC()
        st = _nt.NtQuerySemaphore(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQuerySemaphore", "查询信号量状态失败")
        return {"current": s.CurrentCount, "maximum": s.MaximumCount}
    if kind == "Event":
        s = _EVENT_BASIC()
        st = _nt.NtQueryEvent(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryEvent", "查询事件状态失败")
        return {"type": "manual" if s.Type == 0 else "auto", "signaled": bool(s.State)}
    if kind == "Timer":
        s = _TIMER_BASIC()
        st = _nt.NtQueryTimer(h, 0, ctypes.byref(s), ctypes.sizeof(s), None)
        if st:
            raise NtStatusError(st, "NtQueryTimer", "查询定时器状态失败")
        return {"signaled": bool(s.State),
                "remainingMs": max(0.0, s.RemainingTime / -10000.0) if s.RemainingTime < 0 else 0.0}
    return {}


def _wait0(h: int) -> bool:
    return _k32.WaitForSingleObject(h, 0) == WAIT_OBJECT_0


def lab_state() -> dict:
    """快层：实验台全部对象状态（毫秒级，可自动加载）。"""
    items = []
    for key in _LAB_DEFS:
        kind = _LAB_DEFS[key][0]
        h = _lab_handle(key)
        items.append({
            "key": key, "kind": kind, "name": f"Local\\MOSLabLab{key.capitalize()}",
            "desc": _LAB_DESCS[key], **_query_state(kind, h),
        })
    return {"pid": os.getpid(), "items": items}


# 操作集：op → (合法 kind, 执行器)。返回是否生效（如 acquire 失败=False）。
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
    """实验台操纵：执行 op 后返回最新状态。"""
    if key not in _LAB_DEFS:
        raise NotFoundError(f"实验台对象 {key} 不存在")
    try:
        _op_exec(key, op)
    except ValueError:
        raise NotFoundError(f"对象 {key} 不支持操作 {op}") from None
    return lab_state()


# ================= 系统枚举（深扫 + 缓存） =================

class _HANDLE_ENTRY_EX(ctypes.Structure):
    _fields_ = [("object", ctypes.c_void_p), ("pid", ctypes.c_size_t),
                ("handle", ctypes.c_size_t), ("granted", wt.DWORD),
                ("backtrace", wt.USHORT), ("type_idx", wt.USHORT),
                ("attrs", wt.DWORD), ("reserved", wt.DWORD)]


class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [("Length", wt.USHORT), ("MaximumLength", wt.USHORT), ("Buffer", wt.LPWSTR)]


_SYNC_TYPE_NAMES = ("Mutant", "Semaphore", "Event", "Timer")
_SCAN_TTL = 3.0            # 防连点重扫（手动触发 + 短 TTL）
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
            raise NtStatusError(st, "NtQuerySystemInformation", "句柄表扫描失败")
        return buf.raw[:ret.value]


def _type_index_names(entries: list[tuple[int, int, int]],
                      anchors: dict[int, str]) -> dict[int, str]:
    """类型索引→类型名。类型索引跨系统/重启随机化，绝不写死。

    解析优先级：① 锚点（本进程自建对象，其 type_idx 可在句柄表中直接
    对上，零复制零风险）；② 复制样本句柄 + NtQueryObject(
    ObjectTypeInformation)——该查询本身不会挂死，样本按「本进程优先」
    排序（受保护系统进程的句柄复制必失败，快速跳过）。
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
                # 本进程句柄：无需 OpenProcess，直接复制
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
    """本进程自建对象的 type_idx → 类型名（含临时 waitable timer 补 Timer 锚）。"""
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
    """全系统同步句柄明细 [(pid, handle, type_name, granted)]。"""
    raw = _query_buffer(64)   # SystemExtendedHandleInformation
    if raw is None or len(raw) < 16:
        raise NtStatusError(0, "NtQuerySystemInformation", "句柄表扫描返回为空")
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
            continue   # 其他类型的 MODIFY_STATE 位含义不同，不混淆标注
        if (granted & bit) == bit and name not in out:
            out.append(name)
    return out or [f"0x{granted:08X}"]


def scan(force: bool = False) -> dict:
    """深扫（手动触发）：全系统同步对象聚合 + 明细入缓存。TTL 防连点。"""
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
    """深层：指定进程的同步句柄明细（从缓存过滤，无缓存则先扫）。"""
    if not _scan_cache["agg"] or pid not in _scan_cache["entries"]:
        scan()
    got = _scan_cache["entries"].get(pid, {})
    items = [it for lst in got.values() for it in lst]
    return {"pid": pid, "total": len(items),
            "items": items[:500], "truncated": len(items) > 500}


# ================= 单句柄检视（深层） =================

def handle_info(pid: int, handle: int) -> dict:
    """深层：复制目标句柄 → 类型名 + 对象名（超时线程防挂死）+ 类型状态。"""
    src = _k32.OpenProcess(PROCESS_DUP_HANDLE, False, pid)
    if not src:
        raise NotFoundError(f"进程 {pid} 无法打开（可能受保护或已退出）")
    dup = wt.HANDLE()
    ok = _k32.DuplicateHandle(src, wt.HANDLE(handle), _k32.GetCurrentProcess(),
                              ctypes.byref(dup), 0, False, DUPLICATE_SAME_ACCESS)
    _k32.CloseHandle(src)
    if not ok:
        raise NotFoundError(f"句柄 0x{handle:X} 复制失败（可能已关闭）")
    try:
        return _inspect_dup(dup.value)
    finally:
        _k32.CloseHandle(dup)


def _object_name_safe(h: int, timeout: float = 0.5) -> str | None:
    """对象名查询（ObjectNameInformation）带超时线程——历史教训：对某些
    对象（File/Key/ALPC）该调用会永久阻塞内核；同步类型通常安全但兜底。"""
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
        raise NtStatusError(st, "NtQueryObject", "查询类型信息失败")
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
