# -*- coding: utf-8 -*-
"""Memory Management / sharedmem: shared memory and mapped-file lab (3.5.4~3.5.7).

Three live surfaces, all in-process writes stay self-process:
- Named pagefile-backed section (CreateFileMappingW + MapViewOfFile): the
  service process owns the section object; a resident helper child process
  opens it by name and reports its identity over the shared memory itself
  (protocol slots), which is the cross-process evidence — two address spaces,
  one physical page set. QueryWorkingSetEx on both sides shows the Shared bit
  and share count of the same pages.
- File-backed mapping (3.5.7): map a real file read-write, edit, flush;
  GetMappedFileNameW names the mapped region (pagefile-backed sections have
  no mapped-file name — verified empirically, ERROR_FILE_INVALID).
- Shared module / I&D views reuse wsview.scan() aggregates: per-module
  shared-page comparison across processes and the RX vs data page split
  (3.5.6 / 3.5.4). No separate deep scan here — compute discipline.

Section protocol (all u64 little-endian slots at fixed offsets):
  0x0000 magic "MOSM" + version       0x0008 parent pid + created ts
  0x0018 peer pid + beat + alive ts   0x0030 peer WSEX valid + share
  0x0040 stop flag                    0x1000 user data area (text)
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import subprocess
import sys
import tempfile
import time

from moslab.core import wsview
from moslab.core.errors import MoslabError

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

INVALID_HANDLE_VALUE = wt.HANDLE(-1)
PAGE_READWRITE = 0x04
FILE_MAP_READ = 0x0004
FILE_MAP_WRITE = 0x0002
CREATE_NO_WINDOW = 0x08000000
ERROR_ALREADY_EXISTS = 183

PAGE_SIZE = 4096
USER_OFF = 0x1000            # user text area starts at page 1

k32.CreateFileMappingW.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD, wt.DWORD, wt.DWORD, wt.LPCWSTR]
k32.CreateFileMappingW.restype = wt.HANDLE
k32.OpenFileMappingW.argtypes = [wt.DWORD, wt.BOOL, wt.LPCWSTR]
k32.OpenFileMappingW.restype = wt.HANDLE
k32.MapViewOfFile.argtypes = [wt.HANDLE, wt.DWORD, wt.DWORD, wt.DWORD, ctypes.c_size_t]
k32.MapViewOfFile.restype = ctypes.c_void_p
k32.UnmapViewOfFile.argtypes = [ctypes.c_void_p]
k32.FlushViewOfFile.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.GetCurrentProcess.restype = wt.HANDLE
k32.GetCurrentProcessId.restype = wt.DWORD
k32.QueryDosDeviceW.argtypes = [wt.LPCWSTR, wt.LPWSTR, wt.DWORD]
k32.QueryDosDeviceW.restype = wt.DWORD
k32.CreateFileW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.c_void_p, wt.DWORD, wt.DWORD, wt.HANDLE]
k32.CreateFileW.restype = wt.HANDLE
psapi.QueryWorkingSetEx.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD]
psapi.QueryWorkingSetEx.restype = wt.BOOL
psapi.GetMappedFileNameW.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.LPWSTR, wt.DWORD]
psapi.GetMappedFileNameW.restype = wt.DWORD

MAGIC = 0x4D4F534D   # "MOSM"
PEER_SCRIPT = os.path.join(os.path.dirname(__file__), "sharedmem_peer.py")
ALIVE_WINDOW = 3.0   # seconds since peer alive_ts before it counts as gone


class _WSEX(ctypes.Structure):
    _fields_ = [("VirtualAddress", ctypes.c_void_p), ("Flags", ctypes.c_size_t)]


# ---- named sections (pagefile-backed) -----------------------------------------

_sections: dict[str, dict] = {}   # name -> {handle, base, size, created, peer: Popen|None}


def _u64(base: int, off: int) -> int:
    return int.from_bytes(ctypes.string_at(base + off, 8), "little")


def _put_u64(base: int, off: int, v: int) -> None:
    ctypes.memmove(base + off, int(v & 0xFFFFFFFFFFFFFFFF).to_bytes(8, "little"), 8)


def _open_self() -> int:
    return k32.GetCurrentProcess()


def _wsex_flags(base: int, n_pages: int) -> list[int]:
    """QueryWorkingSetEx for the first n pages of the view (self process)."""
    h = _open_self()
    arr = (_WSEX * n_pages)()
    for i in range(n_pages):
        arr[i].VirtualAddress = ctypes.c_void_p(base + i * PAGE_SIZE)
    if not psapi.QueryWorkingSetEx(h, arr, ctypes.sizeof(arr)):
        return [0] * n_pages
    return [int(arr[i].Flags) for i in range(n_pages)]


def section_create(name: str, size_pages: int = 16) -> dict:
    """Create (or adopt an existing) named section and map a RW view."""
    name = (name or "").strip()
    if not name or len(name) > 80:
        raise MoslabError("sm_bad_name", "Mapping name must be 1-80 characters")
    size_pages = max(2, min(int(size_pages), 256))
    if name in _sections:
        raise MoslabError("sm_exists", f"Mapping {name} is already managed")
    size = size_pages * PAGE_SIZE
    handle = k32.CreateFileMappingW(INVALID_HANDLE_VALUE, None, PAGE_READWRITE, 0, size, name)
    if not handle:
        raise MoslabError("sm_create_failed", f"CreateFileMapping failed (err {ctypes.get_last_error()})")
    existing = ctypes.get_last_error() == ERROR_ALREADY_EXISTS
    base = k32.MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, 0)
    if not base:
        k32.CloseHandle(handle)
        raise MoslabError("sm_map_failed", f"MapViewOfFile failed (err {ctypes.get_last_error()})")
    b = int(base)
    if not existing:   # fresh object: write the protocol header
        ctypes.memmove(b, MAGIC.to_bytes(4, "little") + (1).to_bytes(4, "little"), 8)
        _put_u64(b, 0x08, os.getpid())
        _put_u64(b, 0x10, int(time.time()))
    else:              # adopt: verify the magic so we never map a stranger's object
        if _u64(b, 0) & 0xFFFFFFFF != MAGIC:
            k32.UnmapViewOfFile(base)
            k32.CloseHandle(handle)
            raise MoslabError("sm_not_ours", "An object with this name already exists and does not follow the lab protocol")
    rec = {"handle": handle, "base": b, "size": size, "created": int(time.time()), "peer": None}
    _sections[name] = rec
    return section_info(name)


def section_info(name: str) -> dict:
    rec = _sections.get(name)
    if not rec:
        raise MoslabError("sm_not_found", f"Mapping {name} does not exist")
    b, size = rec["base"], rec["size"]
    user_len = size - USER_OFF
    text = ctypes.string_at(b + USER_OFF, user_len).split(b"\x00")[0].decode("utf-8", "replace")
    # share evidence over the whole section (16 pages typical, bounded)
    flags = _wsex_flags(b, min(size // PAGE_SIZE, 256))
    pages = []
    for i, f in enumerate(flags):
        if f:
            pages.append({"pg": i, "valid": f & 1, "share": (f >> 1) & 0x7,
                          "shared": bool((f >> 15) & 1)})
    return {
        "name": name,
        "pid": os.getpid(),
        "base": f"0x{b:012X}",
        "size": size,
        "size_pages": size // PAGE_SIZE,
        "created": rec["created"],
        "text": text,
        "pages": pages,
        "pages_touched": len(pages),
        "pages_valid": sum(1 for p in pages if p["valid"]),
        "pages_shared": sum(1 for p in pages if p["shared"] and p["valid"]),
        "max_share": max((p["share"] for p in pages), default=0),
        "peer": peer_status(rec),
    }


def section_write(name: str, text: str, touch: bool = False) -> dict:
    rec = _sections.get(name)
    if not rec:
        raise MoslabError("sm_not_found", f"Mapping {name} does not exist")
    data = text.encode("utf-8")
    cap = rec["size"] - USER_OFF
    if len(data) > cap:
        raise MoslabError("sm_too_long", f"Content exceeds capacity ({len(data)} > {cap} bytes)")
    ctypes.memmove(rec["base"] + USER_OFF, data + b"\x00" * (cap - len(data)), cap)
    if touch:   # fault in every data page (last byte each; header and text stay intact)
        for pg in range(1, rec["size"] // PAGE_SIZE):
            ctypes.memmove(rec["base"] + pg * PAGE_SIZE + PAGE_SIZE - 1, b"x", 1)
    return {"name": name, "written": len(data)}


def section_close(name: str) -> dict:
    rec = _sections.pop(name, None)
    if not rec:
        raise MoslabError("sm_not_found", f"Mapping {name} does not exist")
    _peer_stop_rec(rec, timeout=3.0)
    k32.UnmapViewOfFile(ctypes.c_void_p(rec["base"]))
    k32.CloseHandle(rec["handle"])
    return {"name": name, "closed": True}


# ---- peer helper process (cross-process evidence) ------------------------------

def _peer_slot_write(rec: dict, pid: int = 0) -> None:
    """Clear (or pre-set) the peer slots in the section header."""
    b = rec["base"]
    if pid:
        _put_u64(b, 0x18, pid)
    else:
        for off in (0x18, 0x20, 0x28, 0x30, 0x38, 0x40):
            _put_u64(b, off, 0)


def _peer_python() -> str:
    """Base interpreter (stdlib is enough for the peer) — skips the venv
    launcher's re-exec chain, which intermittently fails with rc=5 under
    hidden-window services (verified empirically)."""
    cand = os.path.join(sys.base_prefix, "python.exe")
    return cand if os.path.exists(cand) else sys.executable


def peer_start(name: str) -> dict:
    rec = _sections.get(name)
    if not rec:
        raise MoslabError("sm_not_found", f"Mapping {name} does not exist")
    if rec["peer"] and rec["peer"].poll() is None:
        raise MoslabError("sm_peer_running", "The peer process is already running")
    _peer_slot_write(rec)
    proc = subprocess.Popen(
        [_peer_python(), "-u", PEER_SCRIPT, name],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=CREATE_NO_WINDOW, cwd=os.path.dirname(PEER_SCRIPT) or ".",
    )
    rec["peer"] = proc
    return peer_status(rec)


def _peer_stop_rec(rec: dict, timeout: float = 3.0) -> None:
    proc = rec.get("peer")
    if not proc:
        return
    if proc.poll() is None:   # request exit via the section's stop slot
        _put_u64(rec["base"], 0x40, 1)
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1.0)
    # fully reap: close pipe handles so nothing lingers for later spawns
    for stream in (proc.stdout, proc.stderr):
        if stream:
            try:
                stream.close()
            except Exception:
                pass
    rec["peer"] = None


def peer_stop(name: str) -> dict:
    rec = _sections.get(name)
    if not rec:
        raise MoslabError("sm_not_found", f"Mapping {name} does not exist")
    _peer_stop_rec(rec)
    _peer_slot_write(rec)
    return {"name": name, "stopped": True}


def peer_status(rec: dict) -> dict:
    b = rec["base"]
    proc = rec.get("peer")
    pid = _u64(b, 0x18)
    beat = _u64(b, 0x20)
    alive_ts = _u64(b, 0x28)
    valid = _u64(b, 0x30)
    share = _u64(b, 0x38)
    fresh = alive_ts > 0 and (time.time() - alive_ts) < ALIVE_WINDOW
    exited = proc is not None and proc.poll() is not None
    err = ""
    if exited:
        for stream in (proc.stderr, proc.stdout):
            if stream:
                try:
                    err += stream.read().decode("utf-8", "replace").strip()[-300:] + " "
                except Exception:
                    pass
    return {
        "pid": pid or None,
        "beat": beat or None,
        "alive": bool(fresh and not exited),
        "wsex_valid": valid or None,
        "wsex_share": share or None,
        "exited": bool(exited),
        "rc": proc.returncode if exited else None,
        "error": err or None,
    }


# ---- file-backed mapped file (3.5.7) -------------------------------------------

_file_map: dict | None = None   # {path, handle, base, size, mapped_name}


def _dos_path(device_path: str) -> str:
    """\\Device\\HarddiskVolumeN\\... -> C:\\... via QueryDosDeviceW."""
    if not device_path.startswith("\\Device\\"):
        return device_path
    for i in range(ord("A"), ord("Z") + 1):
        drv = ctypes.create_unicode_buffer(1024)
        n = k32.QueryDosDeviceW(f"{chr(i)}:", drv, 1024)
        if n and device_path.startswith(drv.value):
            return f"{chr(i)}:" + device_path[len(drv.value):]
    return device_path


def file_map(path: str, size_mb: float = 1.0) -> dict:
    """Map a real file read-write (created sparse if missing), unnamed section.

    Relative paths land under %TEMP%\\MOSLab-sharedmem so the lab never litters
    the working directory."""
    global _file_map
    if _file_map:
        file_close()
    if os.path.isabs(path):
        path = os.path.abspath(path)
    else:
        base_dir = os.path.join(tempfile.gettempdir(), "MOSLab-sharedmem")
        os.makedirs(base_dir, exist_ok=True)
        path = os.path.join(base_dir, os.path.basename(path.strip()) or "sample.bin")
    path = os.path.abspath(path)
    d = os.path.dirname(path)
    if not os.path.isdir(d):
        raise MoslabError("sm_bad_path", f"Directory does not exist ({d})")
    if not os.path.exists(path):
        size = int(max(0.1, min(size_mb, 64)) * 1048576)
        with open(path, "wb") as f:
            f.truncate(size)
    handle = _create_file_handle(path)
    if not handle:
        raise MoslabError("sm_open_failed", f"File open failed (err {ctypes.get_last_error()})")
    fm = k32.CreateFileMappingW(handle, None, PAGE_READWRITE, 0, 0, None)
    if not fm:
        k32.CloseHandle(handle)
        raise MoslabError("sm_create_failed", f"CreateFileMapping failed (err {ctypes.get_last_error()})")
    base = k32.MapViewOfFile(fm, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, 0)
    if not base:
        k32.CloseHandle(fm)
        k32.CloseHandle(handle)
        raise MoslabError("sm_map_failed", f"MapViewOfFile failed (err {ctypes.get_last_error()})")
    b = int(base)
    fsize = os.path.getsize(path)
    # the region should carry the file's name in the mapping-name query
    h = _open_self()
    buf = ctypes.create_unicode_buffer(1024)
    n = psapi.GetMappedFileNameW(h, ctypes.c_void_p(b), buf, 1024)
    mapped_name = _dos_path(buf.value) if n else ""
    _file_map = {"path": path, "handle": handle, "fm": fm, "base": b,
                 "size": fsize, "mapped_name": mapped_name}
    return file_state()


def _create_file_handle(path: str) -> int:
    # GENERIC_READ|GENERIC_WRITE = 0xC0000000; OPEN_ALWAYS = 4; FILE_ATTRIBUTE_NORMAL = 0x80
    return k32.CreateFileW(path, 0xC0000000, 0, None, 4, 0x80, None)


def file_state() -> dict:
    if not _file_map:
        raise MoslabError("sm_no_file_map", "No file mapping")
    fm = _file_map
    text = ctypes.string_at(fm["base"], min(fm["size"], 65536)).split(b"\x00")[0].decode("utf-8", "replace")
    flags = _wsex_flags(fm["base"], min(fm["size"] // PAGE_SIZE, 64))
    return {
        "path": fm["path"],
        "size": fm["size"],
        "base": f"0x{fm['base']:012X}",
        "mapped_name": fm["mapped_name"],
        "text": text,
        "pages_valid": sum(1 for f in flags if f & 1),
        "pages_touched": sum(1 for f in flags if f),
    }


def file_write(text: str) -> dict:
    if not _file_map:
        raise MoslabError("sm_no_file_map", "No file mapping")
    fm = _file_map
    data = text.encode("utf-8")
    cap = min(fm["size"], 65536)
    if len(data) > cap:
        raise MoslabError("sm_too_long", f"Content exceeds the preview capacity ({len(data)} > {cap} bytes)")
    ctypes.memmove(fm["base"], data + b"\x00" * (cap - len(data)), cap)
    if not k32.FlushViewOfFile(ctypes.c_void_p(fm["base"]), 0):
        raise MoslabError("sm_flush_failed", f"FlushViewOfFile failed (err {ctypes.get_last_error()})")
    return file_state()


def file_close() -> dict:
    global _file_map
    if not _file_map:
        raise MoslabError("sm_no_file_map", "No file mapping")
    fm = _file_map
    k32.UnmapViewOfFile(ctypes.c_void_p(fm["base"]))
    k32.CloseHandle(fm["fm"])
    k32.CloseHandle(fm["handle"])
    _file_map = None
    return {"path": fm["path"], "closed": True}


# ---- cross-process module / I&D views (reuse wsview scans) ---------------------

def _scan_safe(pid: int) -> dict:
    try:
        return {"ok": True, **wsview.scan(int(pid))}
    except MoslabError as e:
        return {"ok": False, "pid": int(pid), "code": e.code, "message": str(e)}


def modules_compare(pids: list[int], refresh: bool = False) -> dict:
    """Per-module shared-page comparison across processes (3.5.6).

    Reuses wsview deep-scan caches; refresh=True recomputes each pid once.
    """
    scans = []
    for pid in pids:
        if refresh:
            try:
                wsview.scan(int(pid), refresh=True)
            except MoslabError:
                pass
        scans.append(_scan_safe(pid))
    table: dict[str, dict] = {}
    for s in scans:
        if not s.get("ok"):
            continue
        for row in s["modules"]:
            ent = table.setdefault(row["name"], {"module": row["name"], "path": row["path"], "procs": {}})
            ent["procs"][str(s["pid"])] = {
                "pages": row["pages"], "shared": row["shared"], "private": row["private"],
                "transition": row["transition"], "share_hist": row["share_hist"],
            }
    rows = sorted(table.values(),
                  key=lambda r: -sum(p["shared"] for p in r["procs"].values()))
    return {
        "pids": pids,
        "scans": [{"pid": s.get("pid"), "ok": s.get("ok"), "name": s.get("name"),
                   "code": s.get("code"), "message": s.get("message")} for s in scans],
        "modules": rows[:60],
    }


def idd(pid: int, refresh: bool = False) -> dict:
    """Separated instruction and data spaces (3.5.4): per-module RX vs data pages.

    Reuses wsview deep-scan (protect_hist per module). RX = protections starting
    with "execute"; data = readonly / readcopy(PAGE_READWRITE) / writecopy / COW.
    """
    scan = wsview.scan(int(pid), refresh=refresh)
    rows = []
    for m in scan["modules"]:
        ph = m.get("protect_hist", {})
        exec_p = sum(v for k, v in ph.items() if k.startswith("execute"))
        ro_p = ph.get("readonly", 0)
        # "readcopy" slot holds PAGE_READWRITE, "writecopy" holds PAGE_WRITECOPY (COW)
        rw_p = ph.get("readcopy", 0) + ph.get("writecopy", 0)
        rows.append({
            "name": m["name"], "path": m["path"], "pages": m["pages"],
            "exec": exec_p, "readonly": ro_p, "readwrite": rw_p,
            "shared": m["shared"], "private": m["private"],
            "transition": m["transition"],
        })
    rows.sort(key=lambda r: -r["exec"])
    return {
        "pid": scan["pid"],
        "name": scan["name"],
        "self": scan["self"],
        "ts": scan["ts"],
        "modules": rows[:60],
        "totals": {
            "exec": sum(r["exec"] for r in rows),
            "readonly": sum(r["readonly"] for r in rows),
            "readwrite": sum(r["readwrite"] for r in rows),
            "shared": scan["shared"],
            "private": scan["private"],
        },
    }
