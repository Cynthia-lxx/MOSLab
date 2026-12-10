# -*- coding: utf-8 -*-
"""sharedmem peer: resident helper process for the cross-process section lab.

Started only by peer_start() in core/sharedmem.py via subprocess; argv is the
section name. Opens the named section (OpenFileMappingW + MapViewOfFile), then
beats into the protocol slots every 500ms — pid, heartbeat counter, alive
timestamp, and its own QueryWorkingSetEx view of the shared pages. Exits when
the stop slot (0x40) is set by the parent, which also releases the section.
Exit codes: 0 normal stop, 2 section open/verify failure (stderr carries the
reason), 3 bad usage.

The slots (all u64 little-endian, offsets shared with core/sharedmem.py):
  0x0018 peer pid        0x0020 beat        0x0028 alive ts
  0x0030 wsex valid      0x0038 wsex share  0x0040 stop flag
"""
import ctypes
import ctypes.wintypes as wt
import sys
import time

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

PAGE_SIZE = 4096
OFF_PID = 0x18
OFF_BEAT = 0x20
OFF_ALIVE = 0x28
OFF_VALID = 0x30
OFF_SHARE = 0x38
OFF_STOP = 0x40
MAGIC = 0x4D4F534D

FILE_MAP_READ = 0x0004
FILE_MAP_WRITE = 0x0002

k32.OpenFileMappingW.argtypes = [wt.DWORD, wt.BOOL, wt.LPCWSTR]
k32.OpenFileMappingW.restype = wt.HANDLE
k32.MapViewOfFile.argtypes = [wt.HANDLE, wt.DWORD, wt.DWORD, wt.DWORD, ctypes.c_size_t]
k32.MapViewOfFile.restype = ctypes.c_void_p
k32.UnmapViewOfFile.argtypes = [ctypes.c_void_p]
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.GetCurrentProcessId.restype = wt.DWORD


class _WSEX(ctypes.Structure):
    _fields_ = [("VirtualAddress", ctypes.c_void_p), ("Flags", ctypes.c_size_t)]


def _u64(base: int, off: int) -> int:
    return int.from_bytes(ctypes.string_at(base + off, 8), "little")


def _put_u64(base: int, off: int, v: int) -> None:
    ctypes.memmove(base + off, int(v & 0xFFFFFFFFFFFFFFFF).to_bytes(8, "little"), 8)


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: sharedmem_peer.py <section name>", file=sys.stderr)
        return 3
    name = sys.argv[1]
    handle = k32.OpenFileMappingW(FILE_MAP_READ | FILE_MAP_WRITE, False, name)
    if not handle:
        print(f"OpenFileMappingW({name}) failed err={ctypes.get_last_error()}", file=sys.stderr)
        return 2
    base = k32.MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, 0)
    if not base:
        print(f"MapViewOfFile failed err={ctypes.get_last_error()}", file=sys.stderr)
        k32.CloseHandle(handle)
        return 2
    b = int(base)
    if _u64(b, 0) & 0xFFFFFFFF != MAGIC:
        print(f"section {name} does not carry the MOSM protocol magic", file=sys.stderr)
        try:
            print(f"first 16 bytes: {ctypes.string_at(b, 16)!r}", file=sys.stderr)
        except OSError as e:
            print(f"header unreadable: {e}", file=sys.stderr)
        k32.UnmapViewOfFile(base)
        k32.CloseHandle(handle)
        return 2

    k32.GetCurrentProcess.restype = wt.HANDLE
    psapi.QueryWorkingSetEx.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD]
    psapi.QueryWorkingSetEx.restype = wt.BOOL
    h_proc = k32.GetCurrentProcess()
    _put_u64(b, OFF_PID, k32.GetCurrentProcessId())
    beat = 0
    try:
        while True:
            if _u64(b, OFF_STOP):
                break
            beat += 1
            _put_u64(b, OFF_BEAT, beat)
            _put_u64(b, OFF_ALIVE, int(time.time()))
            arr = (_WSEX * 1)()   # share evidence: first page of the user area
            ctypes.string_at(b + 0x1000, 1)   # soft-fault the page into this WS first
            arr[0].VirtualAddress = ctypes.c_void_p(b + 0x1000)
            ok = bool(psapi.QueryWorkingSetEx(h_proc, arr, ctypes.sizeof(arr)))
            f = int(arr[0].Flags) if ok else 0
            _put_u64(b, OFF_VALID, f & 1)
            _put_u64(b, OFF_SHARE, (f >> 1) & 0x7)
            time.sleep(0.5)
    finally:
        # clear identity slots so the parent sees the departure immediately
        for off in (OFF_PID, OFF_BEAT, OFF_ALIVE, OFF_VALID, OFF_SHARE):
            _put_u64(b, off, 0)
        k32.UnmapViewOfFile(base)
        k32.CloseHandle(handle)
    return 0


if __name__ == "__main__":
    try:
        _code = main()
    except BaseException:
        import os
        import tempfile
        import traceback
        with open(os.path.join(tempfile.gettempdir(), "moslab_peer_fail.log"), "a", encoding="utf-8") as f:
            traceback.print_exc(file=f)
        raise
    sys.exit(_code)
