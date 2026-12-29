# -*- coding: utf-8 -*-
"""Resource-exhaustion worker child (TestLimit vector semantics, natively).

Runs as an independent subprocess (`python -X utf8 -u reslimit_child.py
'<json>'`) so every allocation lives in a disposable process: killing it
releases committed memory, handles, USER/GDI objects and threads in one
step (process-spray children are the same script in "idle" mode).

Spec (argv[1] JSON):
  {"vector": "...", "count": n, "chunk_mb": n, "size": n, "interval": s}

Output protocol (stdout, one JSON per line, flushed):
  BOOK {...}   progress after every allocation and on quota failure
  DONE {...}   final book right before exit
Non-JSON lines (tracebacks etc.) are ignored by the parent's reader.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import sys
import time

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_u32 = ctypes.WinDLL("user32", use_last_error=True)

# 64-bit hygiene: without explicit restypes the returned pointers/handles
# come back sign-truncated ints and every subsequent use faults
_k32.VirtualAlloc.restype = ctypes.c_void_p
_k32.VirtualAlloc.argtypes = (ctypes.c_void_p, ctypes.c_size_t, wt.DWORD, wt.DWORD)
_k32.VirtualLock.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
_k32.CreateFileMappingW.restype = ctypes.c_void_p
_k32.CreateFileMappingW.argtypes = (wt.HANDLE, ctypes.c_void_p, wt.DWORD, wt.DWORD, wt.DWORD, wt.LPCWSTR)
_k32.MapViewOfFile.restype = ctypes.c_void_p
_k32.MapViewOfFile.argtypes = (ctypes.c_void_p, wt.DWORD, wt.DWORD, wt.DWORD, ctypes.c_size_t)
_k32.CreateEventW.restype = ctypes.c_void_p
_k32.CreateEventW.argtypes = (ctypes.c_void_p, wt.BOOL, wt.BOOL, wt.LPCWSTR)
_k32.CreateThread.restype = wt.HANDLE
_k32.CreateThread.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
                              ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD))
_k32.SetProcessWorkingSetSize.argtypes = (wt.HANDLE, ctypes.c_size_t, ctypes.c_size_t)
_k32.GetProcessWorkingSetSize.argtypes = (wt.HANDLE, ctypes.POINTER(ctypes.c_size_t),
                                          ctypes.POINTER(ctypes.c_size_t))
_u32.CreateWindowExW.restype = ctypes.c_void_p
_u32.CreateWindowExW.argtypes = (wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                                 ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                 wt.HWND, wt.HMENU, wt.HINSTANCE, ctypes.c_void_p)
_u32.CreateMenu.restype = wt.HANDLE

MEM_COMMIT = 0x1000
MEM_RESERVE = 0x2000
MEM_PHYSICAL = 0x400000
MEM_LARGE_PAGES = 0x20000000
PAGE_READWRITE = 0x04
STACK_RESERVATION = 0x00010000
INFINITE = 0xFFFFFFFF

# SE_LOCK_MEMORY_NAME
SE_LOCK_MEMORY = "SeLockMemoryPrivilege"


def _set_privilege(name: str) -> bool:
    adv = ctypes.WinDLL("advapi32", use_last_error=True)
    adv.OpenProcessToken.argtypes = (wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE))
    adv.LookupPrivilegeValueW.argtypes = (wt.LPCWSTR, wt.LPCWSTR, ctypes.POINTER(ctypes.c_longlong))
    adv.AdjustTokenPrivileges.argtypes = (wt.HANDLE, wt.BOOL, ctypes.c_void_p, wt.DWORD,
                                          ctypes.c_void_p, ctypes.c_void_p)
    tok = wt.HANDLE()
    if not adv.OpenProcessToken(_k32.GetCurrentProcess(), 0x28, ctypes.byref(tok)):
        return False
    luid = ctypes.c_longlong()
    if not adv.LookupPrivilegeValueW(None, name, ctypes.byref(luid)):
        return False

    class TP(ctypes.Structure):
        _fields_ = [("count", wt.DWORD), ("luid", ctypes.c_longlong), ("attr", wt.DWORD)]

    tp = TP(1, luid, 2)  # SE_PRIVILEGE_ENABLED
    ok = adv.AdjustTokenPrivileges(tok, False, ctypes.byref(tp), 0, None, None)
    # AdjustTokenPrivileges succeeds even when the privilege is not held:
    # ERROR_NOT_ALL_ASSIGNED (1300) is the actual verdict
    return bool(ok) and ctypes.get_last_error() == 0


class Book:
    def __init__(self) -> None:
        self.count = 0
        self.bytes = 0
        self.error = ""

    def emit(self, tag: str = "BOOK") -> None:
        print(f'{tag} {json.dumps({"count": self.count, "bytes": self.bytes, "error": self.error})}',
              flush=True)


def _fail(book: Book, what: str) -> None:
    book.error = f"{what} WinError {ctypes.get_last_error()}"
    book.emit("DONE")
    sys.exit(0)


def _alloc_loop(book: Book, flags: int, touch: bool, chunk_mb: int, count: int, interval: float) -> None:
    chunk = chunk_mb * 1024 * 1024
    for i in range(count):
        addr = _k32.VirtualAlloc(None, chunk, flags, PAGE_READWRITE)
        if not addr:
            _fail(book, "VirtualAlloc")
        if touch:
            src = ctypes.create_string_buffer(b"\x41", 1)
            for off in range(0, chunk, 4096):
                ctypes.memmove(addr + off, src, 1)
        book.count += 1
        book.bytes += chunk
        book.emit()
        if interval:
            time.sleep(interval)


def _section_loop(book: Book, chunk_mb: int, count: int, interval: float) -> None:
    chunk = chunk_mb * 1024 * 1024
    for _ in range(count):
        h = _k32.CreateFileMappingW(wt.HANDLE(-1), None, PAGE_READWRITE, chunk >> 32,
                                    chunk & 0xFFFFFFFF, None)
        if not h:
            _fail(book, "CreateFileMapping")
        view = _k32.MapViewOfFile(h, 0x0002, 0, 0, 0)  # FILE_MAP_WRITE
        if not view:
            _fail(book, "MapViewOfFile")
        book.count += 1
        book.bytes += chunk
        book.emit()
        if interval:
            time.sleep(interval)


def _awe_loop(book: Book, chunk_mb: int, count: int, interval: float) -> None:
    if not _set_privilege(SE_LOCK_MEMORY):
        book.error = "SeLockMemoryPrivilege unavailable"
        book.emit("DONE")
        sys.exit(0)
    _k32.AllocateUserPhysicalPages.argtypes = (wt.HANDLE, ctypes.POINTER(wt.ULONG),
                                               ctypes.POINTER(wt.ULONG))
    page_size = 4096
    pages = chunk_mb * 1024 * 1024 // page_size
    arr = (wt.ULONG * pages)()
    for _ in range(count):
        n = wt.ULONG(pages)
        if not _k32.AllocateUserPhysicalPages(_k32.GetCurrentProcess(), ctypes.byref(n), arr):
            _fail(book, "AllocateUserPhysicalPages")
        book.count += 1
        book.bytes += n.value * page_size
        book.emit()
        if interval:
            time.sleep(interval)


def _largepages_loop(book: Book, chunk_mb: int, count: int, interval: float) -> None:
    if not _set_privilege(SE_LOCK_MEMORY):
        book.error = "SeLockMemoryPrivilege unavailable"
        book.emit("DONE")
        sys.exit(0)
    chunk = chunk_mb * 1024 * 1024
    for _ in range(count):
        addr = _k32.VirtualAlloc(None, chunk, MEM_LARGE_PAGES | MEM_RESERVE, PAGE_READWRITE)
        if not addr:
            _fail(book, "VirtualAlloc(LARGE_PAGES)")
        book.count += 1
        book.bytes += chunk
        book.emit()
        if interval:
            time.sleep(interval)


def _vlock_loop(book: Book, chunk_mb: int, count: int, interval: float) -> None:
    total = chunk_mb * 1024 * 1024
    if not _k32.SetProcessWorkingSetSize(_k32.GetCurrentProcess(), total + (64 << 20),
                                         total + (128 << 20)):
        _fail(book, "SetProcessWorkingSetSize")
    for _ in range(count):
        addr = _k32.VirtualAlloc(None, total, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE)
        if not addr:
            _fail(book, "VirtualAlloc")
        if not _k32.VirtualLock(addr, total):
            _fail(book, "VirtualLock")
        src = ctypes.create_string_buffer(b"\x41", 1)
        for off in range(0, total, 4096):
            ctypes.memmove(addr + off, src, 1)
        book.count += 1
        book.bytes += total
        book.emit()
        if interval:
            time.sleep(interval)


def _wsmax(book: Book) -> None:
    lo = ctypes.c_size_t()
    hi = ctypes.c_size_t()
    if not _k32.GetProcessWorkingSetSize(_k32.GetCurrentProcess(), ctypes.byref(lo), ctypes.byref(hi)):
        _fail(book, "GetProcessWorkingSetSize")
    if not _k32.SetProcessWorkingSetSize(_k32.GetCurrentProcess(), hi, hi):
        _fail(book, "SetProcessWorkingSetSize")
    # inflate: touch up to the new minimum (hard-capped so the one-shot
    # demo can never commit everything the box has)
    budget = min(hi.value, 512 * 1024 * 1024)
    step = 64 * 1024 * 1024
    touched = 0
    src = ctypes.create_string_buffer(b"\x41", 1)
    while touched < budget:
        n = min(step, budget - touched)
        addr = _k32.VirtualAlloc(None, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE)
        if not addr:
            break
        for off in range(0, n, 4096):
            ctypes.memmove(addr + off, src, 1)
        touched += n
        book.count += 1
        book.bytes = touched
        book.emit()
        time.sleep(0.2)
    book.emit("DONE")
    sys.exit(0)


def _handles_loop(book: Book, count: int, interval: float) -> None:
    for _ in range(count):
        h = _k32.CreateEventW(None, True, False, None)
        if not h:
            _fail(book, "CreateEvent")
        book.count += 1
        book.emit()
        if interval:
            time.sleep(interval)


def _menus_loop(book: Book, count: int, interval: float) -> None:
    _u32.CreateMenu.restype = wt.HANDLE
    for _ in range(count):
        h = _u32.CreateMenu()
        if not h:
            _fail(book, "CreateMenu")
        book.count += 1
        book.emit()
        if interval:
            time.sleep(interval)


def _windows_loop(book: Book, count: int, interval: float) -> None:
    class WNDCLASS(ctypes.Structure):
        _fields_ = [("style", wt.UINT), ("lpfnWndProc", ctypes.c_void_p), ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int), ("hInstance", wt.HANDLE), ("hIcon", wt.HANDLE),
                    ("hCursor", wt.HANDLE), ("hbrBackground", wt.HANDLE), ("lpszMenuName", wt.LPCWSTR),
                    ("lpszClassName", wt.LPCWSTR)]
    # a NULL wndproc faults inside Windows' message dispatch during window
    # creation (uncatchable native AV): route windows to DefWindowProcW
    defproc = ctypes.cast(_u32.DefWindowProcW, ctypes.c_void_p).value
    wc = WNDCLASS(0, defproc, 0, 0, _k32.GetModuleHandleW(None), None, None, None, None,
                  "MOSLAB-RESL")
    if not _u32.RegisterClassW(ctypes.byref(wc)):
        _fail(book, "RegisterClass")
    for _ in range(count):
        hwnd = _u32.CreateWindowExW(0, wc.lpszClassName, None, 0, 0, 0, 1, 1, None, None,
                                    wc.hInstance, None)
        if not hwnd:
            _fail(book, "CreateWindow (desktop heap)")
        book.count += 1
        book.emit()
        if interval:
            time.sleep(interval)


def _gdi_loop(book: Book, size: int, count: int, interval: float) -> None:
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
    gdi32.CreateBitmap.restype = wt.HANDLE
    gdi32.CreateBitmap.argtypes = (ctypes.c_int, ctypes.c_int, wt.UINT, wt.UINT, ctypes.c_void_p)
    for _ in range(count):
        if size <= 0:
            h = gdi32.CreateBitmap(1, 1, 1, 1, None)          # exhaustion mode: 1-bit bitmaps
        else:
            h = gdi32.CreateBitmap(max(1, size * 8), 1, 1, 1, None)  # ~size bytes of bits
        if not h:
            _fail(book, "CreateBitmap (GDI quota)")
        book.count += 1
        book.emit()
        if interval:
            time.sleep(interval)


def _threads_loop(book: Book, count: int, stack_kb: int, interval: float) -> None:
    if stack_kb <= 0:
        stack_kb = 64
    proto = ctypes.WINFUNCTYPE(wt.DWORD, wt.LPVOID)
    keeper = proto(lambda _: 0xFFFFFFFF)  # keeps the callback alive via module ref below
    _sleep = _k32.Sleep
    _sleep.argtypes = (wt.DWORD,)

    def thread_body(_param: int) -> int:
        _sleep(INFINITE)
        return 0

    keeper = proto(thread_body)
    globals()["_KEEPER"] = keeper  # prevent GC of the raw callback
    for _ in range(count):
        h = _k32.CreateThread(None, stack_kb * 1024, keeper, None,
                              STACK_RESERVATION, None)
        if not h:
            _fail(book, "CreateThread")
        book.count += 1
        book.bytes += stack_kb * 1024
        book.emit()
        if interval:
            time.sleep(interval)


def _idle() -> None:
    while True:
        time.sleep(3600)


def main() -> None:
    spec = json.loads(sys.argv[1])
    vector = spec["vector"]
    count = int(spec.get("count", 1))
    chunk_mb = int(spec.get("chunk_mb", 1))
    size = int(spec.get("size", 0))
    interval = float(spec.get("interval", 0))
    book = Book()
    if vector == "idle":
        _idle()
    elif vector == "commit_touch":
        _alloc_loop(book, MEM_COMMIT | MEM_RESERVE, True, chunk_mb, count, interval)
    elif vector == "commit_leak":
        _alloc_loop(book, MEM_COMMIT | MEM_RESERVE, False, chunk_mb, count, interval)
    elif vector == "reserve":
        _alloc_loop(book, MEM_RESERVE, False, chunk_mb, count, interval)
    elif vector == "section":
        _section_loop(book, chunk_mb, count, interval)
    elif vector == "awe":
        _awe_loop(book, chunk_mb, count, interval)
    elif vector == "largepages":
        _largepages_loop(book, chunk_mb, count, interval)
    elif vector == "vlock":
        _vlock_loop(book, chunk_mb, count, interval)
    elif vector == "wsmax":
        _wsmax(book)
    elif vector == "handles":
        _handles_loop(book, count, interval)
    elif vector == "userobj":
        _menus_loop(book, count, interval)
    elif vector == "deskheap":
        _windows_loop(book, count, interval)
    elif vector == "gdi":
        _gdi_loop(book, size, count, interval)
    elif vector == "threads":
        _threads_loop(book, count, size, interval)
    else:
        book.error = f"unknown vector {vector}"
        book.emit("DONE")
        sys.exit(2)
    book.emit("DONE")
    sys.exit(0)


if __name__ == "__main__":
    main()
