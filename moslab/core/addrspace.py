# -*- coding: utf-8 -*-
"""Address Space（地址空间）：只读的进程虚拟内存检查器。

定位与安全边界：
- 只读。全部能力基于 VirtualQueryEx / EnumProcessModulesEx / ReadProcessMemory
  （仅 PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ 打开目标），不触碰任何
  写原语（VirtualAllocEx / WriteProcessMemory 等在本模块中不存在）。
- 本进程展示完整细节；远进程以受限权限打开，打不开的（受保护系统进程）逐个跳过。
- hex 预览有硬上限（默认 256 字节），且只允许落在「已提交且可读」的区域内。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import string
import threading

from moslab.core.errors import MoslabError

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)
ver = ctypes.WinDLL("version", use_last_error=True)

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400

MEM_COMMIT = 0x1000
MEM_RESERVE = 0x2000
MEM_FREE = 0x10000

PAGE_NOACCESS = 0x01
PAGE_GUARD = 0x100
MEM_PRIVATE = 0x20000
MEM_MAPPED = 0x40000
MEM_IMAGE = 0x1000000

MAX_HEX = 256   # 单次 hex 预览硬上限（字节）

_READABLE_PROTECT = {
    0x02, 0x04, 0x20, 0x40,   # READONLY, READCOPY, EXECUTE_READ, READWRITE
    0x08,                     # WRITECOPY
}


class _MBI64(ctypes.Structure):
    class _U(ctypes.Union):
        class _S(ctypes.Structure):
            _fields_ = [("BaseAddress", ctypes.c_void_p), ("AllocationBase", ctypes.c_void_p),
                        ("AllocationProtect", wt.DWORD), ("__alignment1", wt.DWORD),
                        ("RegionSize", ctypes.c_size_t), ("State", wt.DWORD),
                        ("Protect", wt.DWORD), ("Type", wt.DWORD), ("__alignment2", wt.DWORD)]
        _fields_ = [("_s", _S), ("RegionSize", ctypes.c_size_t)]
    _anonymous_ = ["_u", "_s"]   # 双层展平：mbi.BaseAddress / mbi.RegionSize 直取
    _fields_ = [("_u", _U)]


_STATE_NAME = {MEM_COMMIT: "commit", MEM_RESERVE: "reserve", MEM_FREE: "free"}
_TYPE_NAME = {MEM_PRIVATE: "private", MEM_MAPPED: "mapped", MEM_IMAGE: "image"}


def _protect_name(p: int) -> str:
    if p & PAGE_GUARD:
        return "guard"
    names = {0x01: "noaccess", 0x02: "readonly", 0x04: "readcopy", 0x08: "writecopy",
             0x10: "execute", 0x20: "execute_read", 0x40: "execute_readwrite",
             0x80: "execute_writecopy"}
    base = names.get(p & 0xFF, hex(p & 0xFF))
    if p & 0x200:   # PAGE_TARGETS_INVALID 等 modifiers 不单列
        base += "+"
    return base


def _is_readable(protect: int, state: int) -> bool:
    return state == MEM_COMMIT and not (protect & PAGE_GUARD) and (protect & 0xFF) in _READABLE_PROTECT


def _open(pid: int, extra: int = 0) -> int:
    h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | extra, False, pid)
    return h or 0


def _close(h: int) -> None:
    if h:
        k32.CloseHandle(h)


# ---- 进程友好名（exe 版本资源 FileDescription，即任务管理器显示名） ----
# 渐进策略：list_processes 本体毫秒级返回（desc 仅回填缓存中已有的）；
# 缺失项交给后台 daemon 线程补（每 exe 一次版本资源读取，路径级缓存），
# 补完置 desc_ready，前端延迟后补拉一次即可拿到。
_desc_lock = threading.Lock()
_desc_by_path: dict[str, str] = {}     # exe 完整路径 -> FileDescription（"" = 无版本信息）
_desc_pending: set[str] = set()        # 已 kick、尚未完成读取的路径


def _version_fields(path: str) -> dict:
    """读 exe/dll 版本资源的常用 StringFileInfo 字段；任何失败返回 {}（只读文件访问）。"""
    try:
        size = ver.GetFileVersionInfoSizeW(path, None)
        if not size:
            return {}
        data = ctypes.create_string_buffer(size)
        if not ver.GetFileVersionInfoW(path, 0, size, data):
            return {}
        p = ctypes.c_void_p()
        vlen = wt.UINT()
        if (not ver.VerQueryValueW(data, "\\VarFileInfo\\Translation",
                                   ctypes.byref(p), ctypes.byref(vlen))
                or vlen.value < 4 or not p.value):
            return {}
        lang_cp = ctypes.cast(p, ctypes.POINTER(wt.DWORD)).contents.value
        # Translation DWORD：低字 = langID，高字 = codepage（子键形如 040904B0）
        prefix = f"\\StringFileInfo\\{(lang_cp & 0xFFFF):04X}{(lang_cp >> 16):04X}\\"
        out = {}
        for key in ("FileDescription", "FileVersion", "ProductName", "CompanyName"):
            sub = prefix + key
            if ver.VerQueryValueW(data, sub, ctypes.byref(p), ctypes.byref(vlen)) and p.value:
                val = ctypes.wstring_at(p, max(0, vlen.value - 1)).strip()
                if val:
                    out[key] = val
        return out
    except Exception:
        return {}


def _file_description(path: str) -> str:
    """读 exe/dll 版本资源的 FileDescription；任何失败返回 ""（只读文件访问）。"""
    return _version_fields(path).get("FileDescription", "")


def locate(pid: int, addr: int) -> dict:
    """地址定位：addr 落在哪个区域 / 哪个模块内（含偏移）。只读。"""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"无法以只读权限打开进程 {pid}")
    try:
        mods = _module_records(h)
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                mod = next((m for m in mods
                            if m["base"] and m["base"] <= addr < m["base"] + m["size"]), None)
                return {
                    "addr": f"0x{addr:012X}",
                    "found": True,
                    "region": {
                        "base": f"0x{base:012X}",
                        "size": mbi.RegionSize,
                        "size_h": _human(mbi.RegionSize),
                        "state": _STATE_NAME.get(mbi.State, hex(mbi.State)),
                        "protect": _protect_name(mbi.Protect),
                        "type": _TYPE_NAME.get(mbi.Type, hex(mbi.Type)) if mbi.State == MEM_COMMIT else "-",
                        "readable": _is_readable(mbi.Protect, mbi.State),
                    },
                    "region_offset": addr - base,
                    "module": ({"name": mod["name"], "path": mod["path"],
                                "size": mod["size"], "offset": addr - mod["base"]}
                               if mod else None),
                }
        return {"addr": f"0x{addr:012X}", "found": False}
    finally:
        _close(h)


def module_info(pid: int, base: int) -> dict:
    """模块档案：路径 / 映像大小 / 文件 stat / 版本信息。只读。"""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"无法以只读权限打开进程 {pid}")
    try:
        recs = _module_records(h)
        mod = next((m for m in recs if m["base"] == base), None)
        if not mod:
            raise MoslabError("as_no_module", "指定基址不是该进程的模块")
        file_stat = None
        try:
            s = os.stat(mod["path"])
            file_stat = {"size": s.st_size, "mtime": int(s.st_mtime)}
        except OSError:
            pass
        return {
            "pid": pid,
            "base": f"0x{base:012X}",
            "name": mod["name"],
            "path": mod["path"],
            "size": mod["size"],
            "file": file_stat,
            "version": _version_fields(mod["path"]),
        }
    finally:
        _close(h)


def _fill_desc_thread(paths: list[str]) -> None:
    for path in paths:
        desc = _file_description(path)
        with _desc_lock:
            _desc_by_path[path] = desc
            _desc_pending.discard(path)
    with _desc_lock:
        if not _desc_pending:
            pass   # 全部补完；desc_ready 由调用方按 pending/缓存判定


def _desc_ready_for(paths: list[str]) -> bool:
    """当前这批进程的友好名是否全部就绪（缓存命中或判定为无版本信息）。"""
    with _desc_lock:
        return all((not p) or (p in _desc_by_path and p not in _desc_pending) for p in paths)


def _kick_desc_fill(paths: list[str]) -> None:
    """把缺 desc 的路径交给后台线程补（不阻塞调用方）。"""
    with _desc_lock:
        missing = [p for p in paths if p and p not in _desc_by_path and p not in _desc_pending]
        _desc_pending.update(missing)
    if missing:
        threading.Thread(target=_fill_desc_thread, args=(missing,), daemon=True).start()


def list_processes() -> dict:
    """可枚举的进程列表（打不开的只给名字尽力而为；desc 渐进回填）。"""
    n = 4096
    arr = (wt.DWORD * n)()
    needed = wt.DWORD()
    if not psapi.EnumProcesses(ctypes.byref(arr), ctypes.sizeof(arr), ctypes.byref(needed)):
        raise MoslabError("as_enum_failed", "EnumProcesses 失败")
    pids = [arr[i] for i in range(min(n, needed.value // ctypes.sizeof(wt.DWORD))) if arr[i]]
    items, paths = [], []
    for pid in pids:
        name, path = "", ""
        h = _open(pid)
        if h:
            buf = ctypes.create_unicode_buffer(1024)
            size = wt.DWORD(1024)
            if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                path = buf.value
                name = os.path.basename(path)
            _close(h)
        items.append({"pid": pid, "name": name or "(access denied)", "_path": path})
        paths.append(path)
    items.sort(key=lambda x: (x["name"] == "(access denied)", x["name"].lower(), x["pid"]))
    _kick_desc_fill(paths)
    ready = _desc_ready_for(paths)
    with _desc_lock:
        out = [{"pid": it["pid"], "name": it["name"], "desc": _desc_by_path.get(it["_path"], "")}
               for it in items]
    return {"items": out, "self": os.getpid(), "desc_ready": ready}


def _walk_regions(h: int, max_addr: int):
    """从 0 走到 max_addr，产出 (mbi)。VirtualQueryEx 失败即止。"""
    addr = 0
    mbi = _MBI64()
    while addr < max_addr:
        res = k32.VirtualQueryEx(h, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
        if not res:
            break
        yield mbi
        if mbi.RegionSize == 0:   # 防御：步进为 0 会死循环
            break
        addr += mbi.RegionSize   # 64 位线性推进（32 位截断会在 4GB 边界回卷死循环）


class MODULEINFO(ctypes.Structure):
    _fields_ = [("lpBaseOfDll", ctypes.c_void_p), ("SizeOfImage", wt.DWORD),
                ("EntryPoint", ctypes.c_void_p)]


def _module_map(h: int) -> dict:
    """模块基址 -> {name, path}（打不开 VM_READ 的进程返回空表）。"""
    needed = wt.DWORD()
    arr = (ctypes.c_void_p * 4096)()
    LIST_MODULES_ALL = 0x03
    if not psapi.EnumProcessModulesEx(h, ctypes.byref(arr), ctypes.sizeof(arr),
                                      ctypes.byref(needed), LIST_MODULES_ALL):
        return {}
    count = min(4096, needed.value // ctypes.sizeof(ctypes.c_void_p))
    out = {}
    buf = ctypes.create_unicode_buffer(1024)
    mi = MODULEINFO()
    for i in range(count):
        base = arr[i]
        hmod = ctypes.c_void_p(base)
        if not psapi.GetModuleFileNameExW(h, hmod, buf, 1024):
            continue
        path = buf.value
        size = 0
        if psapi.GetModuleInformation(h, hmod, ctypes.byref(mi), ctypes.sizeof(mi)):
            size = mi.SizeOfImage
        out[base] = {"name": os.path.basename(path), "path": path, "size": size}
    return out


def _module_records(h: int) -> list:
    """[{base, name, path, size}]，按基址升序。"""
    return [{"base": b, **v} for b, v in sorted(_module_map(h).items())]


def regions(pid: int, limit: int = 400, offset: int = 0, commit_only: bool = True) -> dict:
    """区域列表（分页）+ 模块映射。commit_only 只看已提交区域。"""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"无法以只读权限打开进程 {pid}")
    try:
        mods = _module_map(h)
        max_addr = 0x7FFFFFFEFFFF
        rows, by_state, by_type, by_protect = [], {}, {}, {}
        total = 0
        for mbi in _walk_regions(h, max_addr):
            state = _STATE_NAME.get(mbi.State, hex(mbi.State))
            by_state[state] = by_state.get(state, 0) + mbi.RegionSize
            if mbi.State == MEM_COMMIT:
                tname = _TYPE_NAME.get(mbi.Type, hex(mbi.Type))
                by_type[tname] = by_type.get(tname, 0) + mbi.RegionSize
                pname = _protect_name(mbi.Protect)
                by_protect[pname] = by_protect.get(pname, 0) + mbi.RegionSize
            if commit_only and mbi.State != MEM_COMMIT:
                continue
            idx = total
            total += 1
            if offset <= idx < offset + limit:
                base = mbi.BaseAddress or 0
                mod = mods.get(mbi.AllocationBase or 0)
                rows.append({
                    "base": f"0x{base:012X}",
                    "size": mbi.RegionSize,
                    "size_h": _human(mbi.RegionSize),
                    "state": state,
                    "protect": _protect_name(mbi.Protect),
                    "type": _TYPE_NAME.get(mbi.Type, "-") if mbi.State == MEM_COMMIT else "-",
                    "module": mod["name"] if mod else "",
                    "module_base": (f"0x{(mbi.AllocationBase or 0):012X}") if mod else None,
                    "readable": _is_readable(mbi.Protect, mbi.State),
                    "_base": base,
                })
        return {
            "pid": pid,
            "items": rows,
            "total": total,
            "truncated": total > offset + limit,
            "modules": len(mods),
            "by_state": {k: _human(v) for k, v in sorted(by_state.items())},
            "by_type": {k: _human(v) for k, v in sorted(by_type.items())},
            "by_protect": {k: _human(v) for k, v in sorted(by_protect.items(),
                          key=lambda kv: -kv[1])},
        }
    finally:
        _close(h)


def summary(pid: int) -> dict:
    """汇总卡：内存负载 + 区域聚合。"""
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [("dwLength", wt.DWORD), ("dwMemoryLoad", wt.DWORD),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
    ms = MEMORYSTATUSEX()
    ms.dwLength = ctypes.sizeof(ms)
    k32.GlobalMemoryStatusEx(ctypes.byref(ms))

    h = _open(pid, PROCESS_VM_READ)
    ws_mb = None
    if h:
        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [("cb", wt.DWORD), ("PageFaultCount", wt.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]
        pmc = PROCESS_MEMORY_COUNTERS()
        pmc.cb = ctypes.sizeof(pmc)
        if psapi.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
            ws_mb = round(pmc.WorkingSetSize / 1048576, 1)
        _close(h)

    name = ""
    h2 = _open(pid)
    if h2:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if k32.QueryFullProcessImageNameW(h2, 0, buf, ctypes.byref(size)):
            name = os.path.basename(buf.value)
        _close(h2)

    r = regions(pid, limit=1, offset=0, commit_only=False)
    return {
        "pid": pid,
        "name": name or "(access denied)",
        "self": pid == os.getpid(),
        "memory_load": ms.dwMemoryLoad,
        "total_phys": _human(ms.ullTotalPhys),
        "avail_phys": _human(ms.ullAvailPhys),
        "working_set_mb": ws_mb,
        "regions_total": r["total"],
        "modules": r["modules"],
        "by_state": r["by_state"],
        "by_type": r["by_type"],
        "by_protect": r["by_protect"],
    }


def hex_preview(pid: int, addr: int, length: int = 128) -> dict:
    """有界只读预览：addr 必须落在目标进程「已提交且可读」的区域内。"""
    length = max(1, min(int(length), MAX_HEX))
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"无法以只读权限打开进程 {pid}")
    try:
        ok_region = False
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                ok_region = _is_readable(mbi.Protect, mbi.State)
                break
        if not ok_region:
            raise MoslabError("as_not_readable", "目标地址不在可读区域内")
        buf = (ctypes.c_ubyte * length)()
        got = ctypes.c_size_t(0)
        if not k32.ReadProcessMemory(h, ctypes.c_void_p(addr), buf, length, ctypes.byref(got)):
            raise MoslabError("as_read_failed", f"ReadProcessMemory 失败（err={ctypes.get_last_error()}）")
        data = bytes(buf[: got.value])
        hexs = data.hex(" ")
        ascii_ = "".join(chr(b) if b in range(32, 127) else "." for b in data)
        printable = {c for c in string.printable[:95]}
        return {"addr": f"0x{addr:012X}", "len": got.value, "hex": hexs, "ascii": ascii_,
                "printable_ratio": round(sum(c in printable for c in ascii_) / max(1, len(ascii_)), 2)}
    finally:
        _close(h)


def _human(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n:.1f} TB"
