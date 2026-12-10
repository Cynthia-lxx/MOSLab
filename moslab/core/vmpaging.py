# -*- coding: utf-8 -*-
"""Core for vmpaging (MOS 3.3 virtual memory + 3.5.3 page size + 3.7 segments).

- pagesize_info(): GetSystemInfo page size / allocation granularity / address
  range, GetLargePageMinimum, and a neutral SeLockMemoryPrivilege probe
  (query-only, no privilege is ever adjusted or granted).
- wow64_selectors(): explicit-trigger deep look. Spawns a suspended 32-bit
  (SysWOW64) child, reads its main thread's segment descriptors via
  GetThreadSelectorEntry, then terminates the child. Short-cached: spawning a
  process is not cheap, the frontend triggers it with a button (compute
  discipline). x64 native mode has flat segments, so only the WOW64 32-bit
  view shows real base/limit values.
"""
from __future__ import annotations

import ctypes
import os
import time
from ctypes import wintypes
from pathlib import Path

from moslab.core.errors import MoslabError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)


class LDT_ENTRY(ctypes.Structure):
    """Raw descriptor table entry; HighWord decoded manually (same bit layout
    as the SDK Bytes/Bits union: BaseMid, Type:5, Dpl:2, Pres:1, LimitHi:4,
    Sys, Default_Big, Granularity, BaseHi)."""

    _fields_ = [
        ("LimitLow", ctypes.c_uint16),
        ("BaseLow", ctypes.c_uint16),
        ("HighWord", ctypes.c_uint32),
    ]


class LUID(ctypes.Structure):
    _fields_ = [("LowPart", ctypes.c_uint32), ("HighPart", ctypes.c_int32)]


class LUID_AND_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("Luid", LUID), ("Attributes", ctypes.c_uint32)]


class TOKEN_PRIVILEGES(ctypes.Structure):
    _fields_ = [("PrivilegeCount", ctypes.c_uint32),
                ("Privileges", LUID_AND_ATTRIBUTES * 1)]


# explicit argtypes: 64-bit handle truncation without them (a lesson already
# paid for in the ConPTY/shell work)
# GetThreadSelectorEntry returns ERROR_NOT_SUPPORTED on x64 Windows (even for
# WOW64 threads); the 32-bit descriptor view lives behind Wow64GetThreadSelectorEntry
kernel32.Wow64GetThreadSelectorEntry.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(LDT_ENTRY),
)
kernel32.Wow64GetThreadSelectorEntry.restype = wintypes.BOOL
kernel32.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
advapi32.OpenProcessToken.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE),
)
advapi32.GetTokenInformation.argtypes = (
    wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
    wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
)
advapi32.LookupPrivilegeValueW.argtypes = (
    wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.POINTER(LUID),
)

# ---- GetSystemInfo (self-process view; the fields shown are page-size facts) ----


class _SI_U(ctypes.Union):
    class _S(ctypes.Structure):
        _fields_ = [
            ("wProcessorArchitecture", ctypes.c_uint16),
            ("wReserved", ctypes.c_uint16),
        ]

    _fields_ = [("dwOemId", ctypes.c_uint32), ("_s", _S)]
    _anonymous_ = ("_s",)


class SYSTEM_INFO(ctypes.Structure):
    _fields_ = [
        ("_u", _SI_U),
        ("dwPageSize", ctypes.c_uint32),
        ("lpMinimumApplicationAddress", ctypes.c_void_p),
        ("lpMaximumApplicationAddress", ctypes.c_void_p),
        ("dwActiveProcessorMask", ctypes.c_size_t),
        ("dwNumberOfProcessors", ctypes.c_uint32),
        ("dwProcessorType", ctypes.c_uint32),
        ("dwAllocationGranularity", ctypes.c_uint32),
        ("wProcessorLevel", ctypes.c_uint16),
        ("wProcessorRevision", ctypes.c_uint16),
    ]
    _anonymous_ = ("_u",)


# ---- SeLockMemoryPrivilege probe (lookup only, never adjusted) ----

TOKEN_QUERY = 0x0008
TokenPrivileges = 3
SE_LOCK_MEMORY = "SeLockMemoryPrivilege"


def _lock_memory_privilege() -> dict:
    """Whether this token holds SeLockMemoryPrivilege and whether it is enabled."""
    htok = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(
        kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(htok)
    ):
        return {"present": False, "enabled": False, "error": "OpenProcessToken failed"}
    try:
        luid = LUID()
        if not advapi32.LookupPrivilegeValueW(None, SE_LOCK_MEMORY, ctypes.byref(luid)):
            return {"present": False, "enabled": False, "error": "unknown privilege name"}
        # query the full privilege list (two-pass size discovery)
        ret_len = wintypes.DWORD()
        advapi32.GetTokenInformation(htok, TokenPrivileges, None, 0, ctypes.byref(ret_len))
        buf = (ctypes.c_char * ret_len.value)()
        if not advapi32.GetTokenInformation(
            htok, TokenPrivileges, buf, ret_len.value, ctypes.byref(ret_len)
        ):
            return {"present": False, "enabled": False, "error": "GetTokenInformation failed"}
        tp = ctypes.cast(buf, ctypes.POINTER(TOKEN_PRIVILEGES)).contents
        count = tp.PrivilegeCount
        # the struct template carries a 1-element array; re-view the raw buffer
        # with the real count before indexing
        arr = (LUID_AND_ATTRIBUTES * count).from_buffer(buf, ctypes.sizeof(ctypes.c_uint32))
        SE_PRIVILEGE_ENABLED = 0x2
        SE_PRIVILEGE_ENABLED_BY_DEFAULT = 0x1
        for i in range(count):
            pa = arr[i]
            if pa.Luid.LowPart == luid.LowPart and pa.Luid.HighPart == luid.HighPart:
                return {
                    "present": True,
                    "enabled": bool(pa.Attributes & SE_PRIVILEGE_ENABLED),
                    "by_default": bool(pa.Attributes & SE_PRIVILEGE_ENABLED_BY_DEFAULT),
                }
        return {"present": False, "enabled": False}
    finally:
        kernel32.CloseHandle(htok)


def pagesize_info() -> dict:
    si = SYSTEM_INFO()
    kernel32.GetSystemInfo(ctypes.byref(si))
    large_min = kernel32.GetLargePageMinimum()
    return {
        "page_size": si.dwPageSize,
        "alloc_granularity": si.dwAllocationGranularity,
        "large_page_min": large_min,
        "large_page_min_pages": large_min // si.dwPageSize if large_min else 0,
        "min_app_addr": f"0x{si.lpMinimumApplicationAddress or 0:016X}",
        "max_app_addr": f"0x{si.lpMaximumApplicationAddress or 0:016X}",
        "va_bits": 48,   # x64 user-space canonical width, stated as fact alongside the ranges
        "lock_privilege": _lock_memory_privilege(),
    }


# ---- WOW64 segment descriptors (explicit trigger + short cache) ----

# WOW64 32-bit flat-model selector values on x64 Windows:
# CS 0x23, DS/ES/SS 0x2B, FS 0x53 (32-bit TEB), GS 0x33 (64-bit TEB — the
# 32-bit descriptor view cannot see it, which is itself evidence for the
# "no real segmentation on x64" story; the row reports as not queryable)
_WOW64_SELECTORS = [
    (0x23, "CS"),
    (0x2B, "SS/DS/ES"),
    (0x53, "FS"),
    (0x33, "GS"),
]

_cache: dict = {"ts": 0.0, "data": None}
_CACHE_TTL = 60.0


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
    ]


def _decode_entry(entry) -> dict:
    """Decode a raw LDT_ENTRY DWORD layout (same bit positions as the SDK union)."""
    hw = entry.HighWord
    base = entry.BaseLow | ((hw & 0xFF) << 16) | (((hw >> 24) & 0xFF) << 24)
    limit_raw = entry.LimitLow | (((hw >> 16) & 0xF) << 16)
    granularity = bool((hw >> 23) & 1)
    default_big = bool((hw >> 22) & 1)
    limit = limit_raw * 4096 + 4095 if granularity else limit_raw
    return {
        "present": bool((hw >> 15) & 1),
        "base": f"0x{base:08X}",
        "limit": f"0x{limit:X}",
        "granularity": granularity,
        "default_big": default_big,
        "dpl": (hw >> 13) & 3,
        "type": (hw >> 8) & 0x1F,
    }


def wow64_selectors(refresh: bool = False) -> dict:
    if not refresh and _cache["data"] is not None and time.time() - _cache["ts"] < _CACHE_TTL:
        return _cache["data"]

    image = Path(os.environ.get("WINDIR", r"C:\Windows")) / "SysWOW64" / "cmd.exe"
    if not image.is_file():
        raise MoslabError("vmp_no_wow64", "SysWOW64 is unavailable (32-bit system or WOW64 not installed)")

    si = STARTUPINFOW()
    si.cb = ctypes.sizeof(si)
    pi = PROCESS_INFORMATION()
    cmdline = ctypes.create_unicode_buffer(f'"{image}" /c exit')
    CREATE_SUSPENDED = 0x4
    if not kernel32.CreateProcessW(
        str(image), cmdline, None, None, False, CREATE_SUSPENDED,
        None, None, ctypes.byref(si), ctypes.byref(pi),
    ):
        raise MoslabError("vmp_spawn_failed", f"CreateProcessW failed, err {ctypes.get_last_error()}")

    t0 = time.perf_counter()
    items = []
    try:
        for sel, name in _WOW64_SELECTORS:
            entry = LDT_ENTRY()
            if kernel32.Wow64GetThreadSelectorEntry(pi.hThread, sel, ctypes.byref(entry)):
                d = _decode_entry(entry)
                d.update({"name": name, "sel": f"0x{sel:04X}", "queried": True})
            else:
                d = {"name": name, "sel": f"0x{sel:04X}", "queried": False,
                     "present": False, "base": "—", "limit": "—",
                     "granularity": False, "default_big": False, "dpl": 0, "type": 0}
            items.append(d)
    finally:
        kernel32.TerminateProcess(pi.hProcess, 0)
        kernel32.CloseHandle(pi.hThread)
        kernel32.CloseHandle(pi.hProcess)

    data = {
        "image": str(image),
        "elapsed_ms": round((time.perf_counter() - t0) * 1000, 1),
        "items": items,
    }
    _cache["ts"] = time.time()
    _cache["data"] = data
    return data
