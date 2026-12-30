# -*- coding: utf-8 -*-
"""Crash-dump configuration and pool-tag readouts (the Crash Lab backend).

Read/write the crash-dump configuration from the authoritative registry key
(HKLM\\SYSTEM\\CurrentControlSet\\Control\\CrashControl). The registry values
are the boot-time source of truth; a write takes effect on the next boot.
The live-apply NT path (NtSetSystemInformation/SystemCrashDumpStateInformation)
carries a versioned configuration-class struct that varies across builds, so
it is deliberately not used here.

Pool tags come from NtQuerySystemInformation(SystemPoolTagInformation). The
26H1-era builds return an 8-byte header before the first entry (older builds
start entries at 4); the parser detects the header size by tag printability.
Layout per entry (x64, stride 40): Tag@0, PagedAllocs@4, PagedFrees@8,
PagedUsed@16 (QWORD), NonPagedAllocs@24, NonPagedFrees@28, NonPagedUsed@32.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import struct
import winreg
from typing import Any

from moslab.core.errors import MoslabError

ntdll = ctypes.WinDLL("ntdll")
ntdll.NtQuerySystemInformation.argtypes = (
    wt.ULONG, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
ntdll.NtQuerySystemInformation.restype = wt.ULONG

SystemPageFileInformation = 18
SystemPoolTagInformation = 22

CRASH_CONTROL_KEY = r"SYSTEM\CurrentControlSet\Control\CrashControl"

# CrashDumpEnabled mapping (Windows Internals ch. 14). "active" is a complete
# dump capped by the FilterPages value.
TYPE_BY_CODE = {
    0: "none", 1: "complete", 2: "kernel", 3: "small", 7: "automatic",
}
CODE_BY_KIND = {"full": 1, "kernel": 2, "active": 1}


def _read_crash_control() -> dict[str, Any]:
    out: dict[str, Any] = {}
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, CRASH_CONTROL_KEY, 0,
                            winreg.KEY_READ) as k:
            for name in ("CrashDumpEnabled", "FilterPages", "AutoReboot",
                         "AlwaysKeepMemoryDump", "Overwrite"):
                try:
                    out[name], _ = winreg.QueryValueEx(k, name)
                except FileNotFoundError:
                    out[name] = None
            try:
                out["DumpFile"], _ = winreg.QueryValueEx(k, "DumpFile")
            except FileNotFoundError:
                out["DumpFile"] = None
            try:
                out["MinidumpDir"], _ = winreg.QueryValueEx(k, "MinidumpDir")
            except FileNotFoundError:
                out["MinidumpDir"] = None
    except OSError as e:
        raise MoslabError("crashcontrol_unreadable", str(e), {"winerror": e.winerror})
    return out


def dump_type_name(enabled: int | None, filter_pages: Any) -> str:
    if enabled is None:
        return "unknown"
    if enabled == 1 and filter_pages not in (None, 0):
        return "active"
    return TYPE_BY_CODE.get(enabled, f"other({enabled})")


def dump_config() -> dict[str, Any]:
    """Current crash-dump configuration plus the pagefile inventory."""
    raw = _read_crash_control()
    kind = dump_type_name(raw.get("CrashDumpEnabled"), raw.get("FilterPages"))
    return {"type": kind, "raw": raw}


def set_dump_type(kind: str) -> dict[str, Any]:
    """Write the dump type to CrashControl (boot-time source of truth).

    full -> CrashDumpEnabled=1; kernel -> 2; active -> 1 + FilterPages=1.
    Requires an admin token; effects start with the next boot."""
    if kind not in CODE_BY_KIND:
        raise MoslabError("bad_dump_kind", f"unknown dump kind {kind!r}",
                          {"kind": kind})
    code = CODE_BY_KIND[kind]
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, CRASH_CONTROL_KEY, 0,
                            winreg.KEY_SET_VALUE) as k:
            winreg.SetValueEx(k, "CrashDumpEnabled", 0, winreg.REG_DWORD, code)
            if kind == "active":
                winreg.SetValueEx(k, "FilterPages", 0, winreg.REG_DWORD, 1)
            else:
                try:
                    winreg.DeleteValue(k, "FilterPages")
                except FileNotFoundError:
                    pass
    except OSError as e:
        if e.winerror == 5:
            raise MoslabError("not_elevated",
                              "writing CrashControl needs an admin token",
                              {"winerror": e.winerror})
        raise MoslabError("crashcontrol_write_failed", str(e),
                          {"winerror": e.winerror})
    return dump_config()


def pagefiles() -> list[dict[str, Any]]:
    """Pagefile inventory via SystemPageFileInformation (sizes are pages)."""
    SIZE = 1 << 16
    buf = ctypes.create_string_buffer(SIZE)
    ret = wt.ULONG(0)
    rc = ntdll.NtQuerySystemInformation(SystemPageFileInformation, buf, SIZE,
                                        ctypes.byref(ret))
    if rc != 0:
        raise MoslabError("pagefile_query_failed", f"status 0x{rc:08x}",
                          {"status": rc})
    out = []
    off = 0
    for _ in range(32):  # bounded walk, NextEntryOffset terminates
        if off >= ret.value:
            break
        next_off, total_pages, in_use, peak = struct.unpack_from("<IIII", buf, off)
        usize, maxlen, ptr = struct.unpack_from("<QII", buf, off + 16)
        name = ""
        if ptr and maxlen:
            raw = buf.raw[ptr:ptr + maxlen] if ptr + maxlen <= SIZE else b""
            name = raw.decode("utf-16-le", "replace").rstrip("\x00")
        out.append({
            "name": name or "(pagefile)",
            "size_mb": round(total_pages * 4096 / 1048576, 1),
            "in_use_mb": round(in_use * 4096 / 1048576, 1),
            "peak_mb": round(peak * 4096 / 1048576, 1),
        })
        if not next_off:
            break
        off += next_off
    return out


def _parse_pool_tags(data: bytes) -> list[dict[str, Any]]:
    count = struct.unpack_from("<I", data, 0)[0]
    if not count:
        return []
    best = None
    for start in (4, 8):  # pre-26H1 header is 4 bytes, 26H1 pads to 8
        stride = (len(data) - start) // count
        if stride < 40:
            continue
        printable = sum(
            1 for i in range(count)
            if all(32 <= b < 127 for b in data[start + i * stride:start + i * stride + 4]))
        if printable >= count * 0.9 and (best is None or printable > best[2]):
            best = (start, stride, printable)
    if best is None:
        raise MoslabError("pool_layout_unknown",
                          "no printable-tag layout matched the pool tag buffer",
                          {"count": count, "len": len(data)})
    start, stride, _ = best
    out = []
    for i in range(count):
        off = start + i * stride
        out.append({
            "tag": data[off:off + 4].decode("latin1"),
            "paged_allocs": struct.unpack_from("<I", data, off + 4)[0],
            "paged_frees": struct.unpack_from("<I", data, off + 8)[0],
            "paged_used": struct.unpack_from("<Q", data, off + 16)[0],
            "nonpaged_allocs": struct.unpack_from("<I", data, off + 24)[0],
            "nonpaged_frees": struct.unpack_from("<I", data, off + 28)[0],
            "nonpaged_used": struct.unpack_from("<Q", data, off + 32)[0],
        })
    return out


def pool_tags() -> dict[str, Any]:
    """Per-tag paged / nonpaged pool usage (NtQuerySystemInformation class 22)."""
    SIZE = 1 << 20
    buf = ctypes.create_string_buffer(SIZE)
    ret = wt.ULONG(0)
    rc = ntdll.NtQuerySystemInformation(SystemPoolTagInformation, buf, SIZE,
                                        ctypes.byref(ret))
    if rc != 0:
        raise MoslabError("pool_query_failed", f"status 0x{rc:08x}", {"status": rc})
    rows = _parse_pool_tags(buf.raw[:ret.value])
    leak = next((r for r in rows if r["tag"] == "Leak"), None)
    return {
        "count": len(rows),
        "paged_total": sum(r["paged_used"] for r in rows),
        "nonpaged_total": sum(r["nonpaged_used"] for r in rows),
        "leak": leak,
        "top": sorted(rows, key=lambda r: -(r["paged_used"] + r["nonpaged_used"]))[:12],
    }
