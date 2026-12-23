# -*- coding: utf-8 -*-
"""Address Space: a read-only process virtual-memory inspector.

Positioning and safety boundary:
- Read-only. All capabilities are based on VirtualQueryEx /
  EnumProcessModulesEx / ReadProcessMemory (targets opened with only
  PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ); no write primitive
  is touched (VirtualAllocEx / WriteProcessMemory etc. do not exist in this
  module).
- This process is shown in full detail; remote processes are opened with
  restricted access and those that cannot be opened (protected system
  processes) are skipped one by one.
- The hex preview has a hard cap (default 256 bytes) and is only allowed to
  land within "committed and readable" regions.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import math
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

MAX_HEX = 256   # hard cap per hex preview (bytes)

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
    _anonymous_ = ["_u", "_s"]   # double flattening: mbi.BaseAddress / mbi.RegionSize accessed directly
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
    if p & 0x200:   # modifiers such as PAGE_TARGETS_INVALID are not listed separately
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


# ---- process friendly names (exe version-resource FileDescription, i.e. the Task Manager display name) ----
# Progressive strategy: list_processes itself returns in milliseconds (desc
# only backfills entries already in the cache); missing items are handed to a
# background daemon thread (one version-resource read per exe, cached by
# path); once filled desc_ready is set and the frontend re-pulls once after a
# delay to get them.
_desc_lock = threading.Lock()
_desc_by_path: dict[str, str] = {}     # full exe path -> FileDescription ("" = no version info)
_desc_pending: set[str] = set()        # paths kicked but not yet finished reading


def _version_fields(path: str) -> dict:
    """Read common StringFileInfo fields from an exe/dll version resource; returns {} on any failure (read-only file access)."""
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
        # Translation DWORD: low word = langID, high word = codepage (subkey like 040904B0)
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
    """Read the FileDescription from an exe/dll version resource; returns "" on any failure (read-only file access)."""
    return _version_fields(path).get("FileDescription", "")


def locate(pid: int, addr: int) -> dict:
    """Address location: which region / which module addr falls in (with offset). Read-only."""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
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
    """Module profile: path / image size / file stat / version info. Read-only."""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
    try:
        recs = _module_records(h)
        mod = next((m for m in recs if m["base"] == base), None)
        if not mod:
            raise MoslabError("as_no_module", "The given base is not a module of this process")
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
            pass   # all backfilled; desc_ready is decided by the caller from pending/cache


def _desc_ready_for(paths: list[str]) -> bool:
    """Whether the friendly names for this batch of processes are all ready (cache hit or judged to have no version info)."""
    with _desc_lock:
        return all((not p) or (p in _desc_by_path and p not in _desc_pending) for p in paths)


def _kick_desc_fill(paths: list[str]) -> None:
    """Hand paths missing desc to a background thread (never blocks the caller)."""
    with _desc_lock:
        missing = [p for p in paths if p and p not in _desc_by_path and p not in _desc_pending]
        _desc_pending.update(missing)
    if missing:
        threading.Thread(target=_fill_desc_thread, args=(missing,), daemon=True).start()


def list_processes() -> dict:
    """Enumerable process list (best-effort name-only for unopenable ones; desc backfilled progressively)."""
    n = 4096
    arr = (wt.DWORD * n)()
    needed = wt.DWORD()
    if not psapi.EnumProcesses(ctypes.byref(arr), ctypes.sizeof(arr), ctypes.byref(needed)):
        raise MoslabError("as_enum_failed", "EnumProcesses failed")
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
    """Walk from 0 to max_addr, yielding (mbi). Stops on VirtualQueryEx failure."""
    addr = 0
    mbi = _MBI64()
    while addr < max_addr:
        res = k32.VirtualQueryEx(h, ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
        if not res:
            break
        yield mbi
        if mbi.RegionSize == 0:   # defensive: a zero stride would loop forever
            break
        addr += mbi.RegionSize   # 64-bit linear advance (32-bit truncation would wrap at the 4GB boundary and loop forever)


class MODULEINFO(ctypes.Structure):
    _fields_ = [("lpBaseOfDll", ctypes.c_void_p), ("SizeOfImage", wt.DWORD),
                ("EntryPoint", ctypes.c_void_p)]


def _module_map(h: int) -> dict:
    """Module base -> {name, path} (returns an empty table for processes whose VM_READ cannot be opened)."""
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
    """[{base, name, path, size}], sorted by base ascending."""
    return [{"base": b, **v} for b, v in sorted(_module_map(h).items())]


def regions(pid: int, limit: int = 400, offset: int = 0, commit_only: bool = True) -> dict:
    """Region list (paginated) + module mapping. commit_only shows committed regions only."""
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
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
            # raw byte totals for inspector payloads (the human strings are
            # display-only; data-inspect needs the real number)
            "by_state_raw": by_state,
            "by_type_raw": by_type,
            "by_protect": {k: _human(v) for k, v in sorted(by_protect.items(),
                          key=lambda kv: -kv[1])},
        }
    finally:
        _close(h)


def summary(pid: int) -> dict:
    """Summary card: memory load + region aggregation."""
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
        "total_phys_raw": ms.ullTotalPhys,
        "avail_phys_raw": ms.ullAvailPhys,
        "working_set_mb": ws_mb,
        "regions_total": r["total"],
        "modules": r["modules"],
        "by_state": r["by_state"],
        "by_type": r["by_type"],
        "by_state_raw": r["by_state_raw"],
        "by_type_raw": r["by_type_raw"],
        "by_protect": r["by_protect"],
    }


def hex_preview(pid: int, addr: int, length: int = 128) -> dict:
    """Bounded read-only preview: addr must fall within a "committed and readable" region of the target process."""
    length = max(1, min(int(length), MAX_HEX))
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
    try:
        ok_region = False
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                ok_region = _is_readable(mbi.Protect, mbi.State)
                break
        if not ok_region:
            raise MoslabError("as_not_readable", "The target address is not in a readable region")
        buf = (ctypes.c_ubyte * length)()
        got = ctypes.c_size_t(0)
        if not k32.ReadProcessMemory(h, ctypes.c_void_p(addr), buf, length, ctypes.byref(got)):
            raise MoslabError("as_read_failed", f"ReadProcessMemory failed (err={ctypes.get_last_error()})")
        data = bytes(buf[: got.value])
        hexs = data.hex(" ")
        ascii_ = "".join(chr(b) if b in range(32, 127) else "." for b in data)
        printable = {c for c in string.printable[:95]}
        return {"addr": f"0x{addr:012X}", "len": got.value, "hex": hexs, "ascii": ascii_,
                "printable_ratio": round(sum(c in printable for c in ascii_) / max(1, len(ascii_)), 2)}
    finally:
        _close(h)


def read_bytes(pid: int, addr: int, length: int) -> bytes:
    """Bounded read-only read for consumers that need raw bytes (disassembly etc.).

    Same region gate as hex_preview: addr must fall within a "committed and
    readable" region; the cap keeps any single call from reading unbounded."""
    length = max(1, min(int(length), ANALYZE_MAX_BYTES))
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
    try:
        ok_region = False
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                ok_region = _is_readable(mbi.Protect, mbi.State)
                break
        if not ok_region:
            raise MoslabError("as_not_readable", "The target address is not in a readable region")
        data, got = _read_sample(h, addr, length, 0x100000)
        return data[:got]
    finally:
        _close(h)


def _human(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n:.1f} TB"


# ---- ImHex-style region analysis (chunked entropy + byte-type distribution +
#      auto annotations; plugins/builtin diagrams.hpp port, bounded sample) ----

ANALYZE_MAX_BYTES = 4 * 1024 * 1024   # hard cap per call (frontend triggers explicitly)
ANALYZE_CHUNK = 4096                  # bytes per chunk for entropy/type stats
PLAINTEXT_RATIO = 0.95                # isgraph+isspace threshold for a "plain text" chunk
SIMILAR_RATIO = 0.95                  # dominant single-byte threshold for a "similar bytes" chunk
MERGE_TOLERANCE_CHUNKS = 32           # adjacent annotations merge across this chunk gap (ImHex)


def _shannon_entropy(buf: bytes) -> float:
    """Entropy in bits/byte, 0..8 (ImHex normalizes min(1, -entropy/8) later)."""
    if not buf:
        return 0.0
    counts = [0] * 256
    for b in buf:
        counts[b] += 1
    ent = 0.0
    n = len(buf)
    for c in counts:
        if c:
            p = c / n
            ent -= p * math.log2(p)
    return ent


def _byte_class(buf: bytes) -> dict:
    """Per-chunk byte-type ratios (0..1) + top-byte histogram entry. Classes
    follow the ImHex byte-type diagram reduced to what matters for memory
    regions."""
    n = len(buf)
    if not n:
        return {}
    letters = digits = punct = space = ctrl = high = zero = 0
    hist = [0] * 256
    for b in buf:
        hist[b] += 1
        if b == 0:
            zero += 1
        elif 0x20 <= b < 0x7F:
            ch = chr(b)
            if ch.isalpha():
                letters += 1
            elif ch.isdigit():
                digits += 1
            elif ch.isspace():
                space += 1
            else:
                punct += 1
        elif b == 0x7F or b < 0x20:
            ctrl += 1
        else:
            high += 1
    top_val = max(range(256), key=lambda v: hist[v])
    return {
        "letters": letters / n, "digits": digits / n, "punct": punct / n,
        "space": space / n, "ctrl": ctrl / n, "high": high / n, "zero": zero / n,
        "printable": (letters + digits + punct + space) / n,
        "top_byte": top_val, "top_ratio": hist[top_val] / n,
    }


def _merge_annotations(flags: list, chunk_bytes: int) -> list:
    """flags: per-chunk kind ('text' | 'similar:N' or None). Adjacent equal-kind
    chunks merge, allowing gaps up to MERGE_TOLERANCE_CHUNKS (ImHex tolerance)."""
    out = []
    run_kind, run_start, run_end = None, 0, 0
    gap = 0
    for i, kind in enumerate(flags):
        if kind is None:
            gap += 1
            if run_kind is not None and gap > MERGE_TOLERANCE_CHUNKS:
                out.append((run_kind, run_start, run_end))
                run_kind = None
            continue
        # normalize 'similar:0x00' -> keep dominant byte per run only if equal
        if run_kind is not None and kind != run_kind and gap <= MERGE_TOLERANCE_CHUNKS:
            out.append((run_kind, run_start, run_end))
            run_kind = None
        if run_kind is None:
            run_kind, run_start = kind, i
        run_end = i
        gap = 0
    if run_kind is not None:
        out.append((run_kind, run_start, run_end))
    ann = []
    for kind, a, b in out:
        if kind == "text":
            ann.append({"off": a * chunk_bytes, "len": (b - a + 1) * chunk_bytes, "kind": "text"})
        else:
            ann.append({"off": a * chunk_bytes, "len": (b - a + 1) * chunk_bytes,
                        "kind": "similar", "byte": int(kind.split(":")[1])})
    return ann


def _read_sample(h: int, addr: int, size: int, chunk: int) -> tuple[bytes, int]:
    """Read up to size bytes chunk by chunk; unreadable holes are skipped
    (per-chunk reads keep one bad subrange from killing the whole scan)."""
    out = bytearray()
    got_total = 0
    buf = (ctypes.c_ubyte * chunk)()
    got = ctypes.c_size_t(0)
    for off in range(0, size, chunk):
        n = min(chunk, size - off)
        if k32.ReadProcessMemory(h, ctypes.c_void_p(addr + off), buf, n, ctypes.byref(got)):
            out += bytes(buf[: got.value])
            got_total += got.value
        else:
            out += b"\x00" * n   # placeholder keeps chunk offsets aligned
    return bytes(out), got_total


def region_analysis(pid: int, addr: int, max_bytes: int = 1024 * 1024) -> dict:
    """Chunked Shannon entropy + byte-type distribution over one readable
    region, with plaintext / similar-byte auto annotations (ImHex diagrams).
    Read-only, bounded sample, explicit trigger from the frontend."""
    max_bytes = max(ANALYZE_CHUNK, min(int(max_bytes), ANALYZE_MAX_BYTES))
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
    try:
        region = None
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                region = mbi
                break
        if region is None or not _is_readable(region.Protect, region.State):
            raise MoslabError("as_not_readable", "The target address is not in a readable region")
        size = min(region.RegionSize - (addr - region.BaseAddress), max_bytes)
        data, got = _read_sample(h, addr, size, ANALYZE_CHUNK)
        chunks = []
        flags = []
        ent_sum = 0.0
        peak = low = None
        for off in range(0, got, ANALYZE_CHUNK):
            block = data[off:off + ANALYZE_CHUNK]
            ent = round(_shannon_entropy(block), 3)
            cls = _byte_class(block)
            chunks.append({"off": off, "entropy": ent,
                           **{k: round(v, 3) for k, v in cls.items()
                              if k not in ("top_byte", "top_ratio")}})
            ent_sum += ent
            if peak is None or ent > peak["entropy"]:
                peak = {"off": off, "entropy": ent}
            if low is None or ent < low["entropy"]:
                low = {"off": off, "entropy": ent}
            kind = None
            if cls["printable"] >= PLAINTEXT_RATIO:
                kind = "text"
            elif cls["top_ratio"] >= SIMILAR_RATIO:
                kind = f"similar:{cls['top_byte']}"
            flags.append(kind)
        return {
            "addr": f"0x{addr:012X}",
            "region_size": region.RegionSize,
            "sampled": got,
            "chunk": ANALYZE_CHUNK,
            "truncated": got < region.RegionSize - (addr - region.BaseAddress),
            "chunk_count": len(chunks),
            "avg_entropy": round(ent_sum / max(1, len(chunks)), 3),
            "peak": peak,
            "low": low,
            "chunks": chunks,
            "annotations": _merge_annotations(flags, ANALYZE_CHUNK),
        }
    finally:
        _close(h)


# ---- strings extraction (ImHex view_find state machine port) ----

STRINGS_MAX_BYTES = 4 * 1024 * 1024   # hard cap per call
STRINGS_MAX_RESULTS = 512             # result cap (frontend pages visually)


def _utf8_check(buf: bytes, i: int) -> int:
    """Validate one UTF-8 sequence at buf[i]; returns (chars, len) or (0, 0).
    Rejects overlong encodings, surrogates and > U+10FFFF (ImHex rules)."""
    b0 = buf[i]
    if b0 < 0x80:
        return b0, 1
    if 0xC2 <= b0 <= 0xDF:
        cp, need = b0 & 0x1F, 1
    elif 0xE0 <= b0 <= 0xEF:
        cp, need = b0 & 0x0F, 2
    elif 0xF0 <= b0 <= 0xF4:
        cp, need = b0 & 0x07, 3
    else:
        return 0, 0
    if i + need >= len(buf):
        return 0, 0
    for k in range(1, need + 1):
        b = buf[i + k]
        if b & 0xC0 != 0x80:
            return 0, 0
        cp = (cp << 6) | (b & 0x3F)
    if need == 2 and cp < 0x800:
        return 0, 0
    if need == 3 and cp < 0x10000:
        return 0, 0
    if 0xD800 <= cp <= 0xDFFF or cp > 0x10FFFF:
        return 0, 0
    return cp, need + 1


def _is_word_byte(b: int) -> bool:
    """Character class for string candidates: printable ASCII plus tab."""
    return (0x20 <= b < 0x7F) or b == 0x09


def _scan_ascii(buf: bytes, min_length: int) -> list:
    out = []
    start = None
    for i, b in enumerate(buf):
        if _is_word_byte(b):
            if start is None:
                start = i
        else:
            if start is not None and i - start >= min_length:
                out.append((start, i - start, "ascii"))
            start = None
    if start is not None and len(buf) - start >= min_length:
        out.append((start, len(buf) - start, "ascii"))
    return out


def _scan_utf16(buf: bytes, min_length: int, little: bool) -> list:
    """UTF-16 strings built from BMP units whose high byte is zero (ImHex
    parity rule: LE odd bytes / BE even bytes must be 0x00)."""
    out = []
    n = len(buf) & ~1
    i = 0
    while i < n:
        start = i
        chars = 0
        text = []
        while i + 1 < n:
            lo, hi = (buf[i], buf[i + 1]) if little else (buf[i + 1], buf[i])
            if hi != 0 or not _is_word_byte(lo):
                break
            text.append(chr(lo))
            chars += 1
            i += 2
        if chars >= min_length:
            out.append((start, i - start, f"utf16{'le' if little else 'be'}", "".join(text)))
        i = max(i, start) + 2
    return out


def _utf8_char_ok(cp: int) -> bool:
    """Character class for UTF-8 string candidates: printable ASCII, tab,
    or any codepoint at/above U+00A0 (real text; excludes C0/C1 controls)."""
    return cp == 0x09 or 0x20 <= cp < 0x7F or cp >= 0xA0


def _scan_utf8(buf: bytes, min_length: int) -> list:
    out = []
    i, n = 0, len(buf)
    while i < n:
        start = i
        chars = 0
        while i < n:
            cp, size = _utf8_check(buf, i)
            if not cp or not _utf8_char_ok(cp):
                break
            chars += 1
            i += size
        if chars >= min_length and i > start:
            try:
                out.append((start, i - start, "utf8", buf[start:i].decode("utf-8")))
            except UnicodeDecodeError:
                pass
            i += 1   # the failing byte may start the next string; skip the terminator
        else:
            i = start + 1
    return out


def strings_scan(pid: int, addr: int, max_bytes: int = 256 * 1024, min_length: int = 5,
                 ascii_: bool = True, utf8: bool = True, utf16le: bool = True,
                 utf16be: bool = False) -> dict:
    """Extract printable strings from one readable region (bounded sample,
    ImHex find-state-machine rules). Read-only, explicit trigger."""
    max_bytes = max(1024, min(int(max_bytes), STRINGS_MAX_BYTES))
    min_length = max(2, min(int(min_length), 128))
    h = _open(pid, PROCESS_VM_READ)
    if not h:
        raise MoslabError("as_open_failed", f"Process {pid} cannot be opened for read")
    try:
        region = None
        for mbi in _walk_regions(h, 0x7FFFFFFEFFFF):
            base = mbi.BaseAddress or 0
            if base <= addr < base + mbi.RegionSize:
                region = mbi
                break
        if region is None or not _is_readable(region.Protect, region.State):
            raise MoslabError("as_not_readable", "The target address is not in a readable region")
        size = min(region.RegionSize - (addr - region.BaseAddress), max_bytes)
        data, got = _read_sample(h, addr, size, ANALYZE_CHUNK)
        results = []
        if ascii_:
            results.extend(_scan_ascii(data, min_length))
        if utf8:
            for off, ln, enc, text in _scan_utf8(data, min_length):
                # skip pure-ASCII runs already covered by the ascii pass
                if not ascii_ or not all(_is_word_byte(b) for b in data[off:off + ln]):
                    results.append((off, ln, enc, text))
        if utf16le:
            results.extend(_scan_utf16(data, min_length, little=True))
        if utf16be:
            results.extend(_scan_utf16(data, min_length, little=False))
        results.sort(key=lambda r: (r[0], r[1]))
        seen = []
        items = []
        for off, ln, enc, *text in results[:STRINGS_MAX_RESULTS * 2]:
            if any(a <= off < a + l for a, l in seen):
                continue
            seen.append((off, ln))
            items.append({
                "off": off,
                "len": ln,
                "enc": enc,
                "text": (text[0] if text else data[off:off + ln].decode("latin-1")),
            })
            if len(items) >= STRINGS_MAX_RESULTS:
                break
        return {
            "addr": f"0x{addr:012X}",
            "sampled": got,
            "truncated_scan": got < region.RegionSize - (addr - region.BaseAddress),
            "truncated_results": len(results) > len(items),
            "min_length": min_length,
            "items": items,
        }
    finally:
        _close(h)
