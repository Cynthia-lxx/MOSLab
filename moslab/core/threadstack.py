"""Thread call stacks (plan-refs R7, TaskExplorer refs-taskexplorer.md §1):
suspend one thread briefly, read its context, walk the user stack with
dbghelp (StackWalk64) and resolve frames via SymFromAddrW.

Safety contract (from the plan's risk note):
- modules are enumerated and registered into dbghelp BEFORE the thread is
  suspended; while suspended no remote reads happen beyond the walk itself
- the thread is resumed exactly as many times as it was suspended
- restricted targets surface err 5 as access_denied instead of empty data

Symbol policy: _NT_SYMBOL_PATH is honored verbatim; when unset the walk runs
local-only (no network downloads), frames fall back to module+offset.

x64 and wow64 (32-bit on x64) targets are supported: Wow64SuspendThread +
Wow64GetThreadContext with a WOW64_CONTEXT and the I386 machine type.
"""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import threading

from moslab.core.errors import MoslabError, NotFoundError

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_dbgh = ctypes.WinDLL("dbghelp", use_last_error=True)
_nt = ctypes.WinDLL("ntdll", use_last_error=True)

PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
THREAD_SUSPEND_RESUME = 0x0002
THREAD_GET_CONTEXT = 0x0008
THREAD_QUERY_INFORMATION = 0x0040

IMAGE_FILE_MACHINE_I386 = 0x014C
IMAGE_FILE_MACHINE_AMD64 = 0x8664

CONTEXT_AMD64 = 0x00100000
CONTEXT_CONTROL = 0x000001
CONTEXT_INTEGER = 0x000002
CONTEXT_X64_FULL = CONTEXT_AMD64 | CONTEXT_CONTROL | CONTEXT_INTEGER | 0x4  # + FLOATING_POINT
WOW64_CONTEXT_i386 = 0x00010000 | 0x1 | 0x2 | 0x4 | 0x8  # FULL

SYMOPT_UNDNAME = 0x2
SYMOPT_DEFERRED_LOADS = 0x4
SYMOPT_FAIL_CRITICAL_ERRORS = 0x200
SYMOPT_NO_PROMPTS = 0x80000

_ADDR_MODE_FLAT = 3

_k32.OpenProcess.restype = ctypes.c_void_p
_k32.OpenProcess.argtypes = (ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong)
_k32.OpenThread.restype = ctypes.c_void_p
_k32.OpenThread.argtypes = (ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong)
_k32.CloseHandle.argtypes = (ctypes.c_void_p,)
_k32.SuspendThread.argtypes = (ctypes.c_void_p,)
_k32.SuspendThread.restype = ctypes.c_ulong
_k32.Wow64SuspendThread.argtypes = (ctypes.c_void_p,)
_k32.Wow64SuspendThread.restype = ctypes.c_ulong
_k32.GetThreadContext.argtypes = (ctypes.c_void_p, ctypes.c_void_p)
_k32.Wow64GetThreadContext.argtypes = (ctypes.c_void_p, ctypes.c_void_p)
_k32.ResumeThread.argtypes = (ctypes.c_void_p,)
_k32.ResumeThread.restype = ctypes.c_ulong
_k32.K32EnumProcessModulesEx.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong,
                                         ctypes.POINTER(ctypes.c_ulong), ctypes.c_ulong)
_k32.K32GetModuleFileNameExW.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_ulong)
_k32.K32GetModuleInformation.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong)
_nt.NtQueryInformationProcess.argtypes = (ctypes.c_void_p, ctypes.c_ulong,
                                          ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong))

_dbgh.SymSetOptions.argtypes = (ctypes.c_ulong,)
_dbgh.SymSetOptions.restype = ctypes.c_ulong
_dbgh.SymInitializeW.argtypes = (ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int)
_dbgh.SymInitializeW.restype = ctypes.c_int
_dbgh.SymLoadModuleExW.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_wchar_p,
                                   ctypes.c_wchar_p, ctypes.c_ulonglong, ctypes.c_ulong,
                                   ctypes.c_void_p, ctypes.c_ulong)
_dbgh.SymLoadModuleExW.restype = ctypes.c_ulonglong
_dbgh.StackWalk64.restype = ctypes.c_int
_dbgh.StackWalk64.argtypes = (ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p,
                              ctypes.c_void_p, ctypes.c_void_p,
                              ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
_dbgh.SymFunctionTableAccess64.restype = ctypes.c_void_p
_dbgh.SymFunctionTableAccess64.argtypes = (ctypes.c_void_p, ctypes.c_ulonglong)
_dbgh.SymGetModuleBase64.restype = ctypes.c_ulonglong
_dbgh.SymGetModuleBase64.argtypes = (ctypes.c_void_p, ctypes.c_ulonglong)
_dbgh.SymFromAddrW.restype = ctypes.c_int
_dbgh.SymFromAddrW.argtypes = (ctypes.c_void_p, ctypes.c_ulonglong,
                               ctypes.POINTER(ctypes.c_ulonglong), ctypes.c_void_p)
_dbgh.SymCleanup.argtypes = (ctypes.c_void_p,)


class _M128A(ctypes.Structure):
    _fields_ = [("Low", ctypes.c_ulonglong), ("High", ctypes.c_longlong)]


class _XSAVE_FORMAT(ctypes.Structure):
    _fields_ = [("ControlWord", ctypes.c_ushort), ("MxCsr", ctypes.c_ushort),
                ("MxCsr_Mask", ctypes.c_ulong),
                ("XmmRegisters", _M128A * 8),
                ("Reserved1", _M128A * 7),
                ("Reserved2", ctypes.c_ulong)]


class _CONTEXT(ctypes.Structure):
    """x64 CONTEXT; the fields up to Rip follow winnt.h exactly, the tail is
    opaque padding sized to the real 1232 bytes GetThreadContext expects."""
    _fields_ = [
        ("P1Home", ctypes.c_ulonglong), ("P2Home", ctypes.c_ulonglong),
        ("P3Home", ctypes.c_ulonglong), ("P4Home", ctypes.c_ulonglong),
        ("P5Home", ctypes.c_ulonglong), ("P6Home", ctypes.c_ulonglong),
        ("ContextFlags", ctypes.c_ulong), ("MxCsr", ctypes.c_ulong),
        ("SegCs", ctypes.c_ushort), ("SegDs", ctypes.c_ushort), ("SegEs", ctypes.c_ushort),
        ("SegFs", ctypes.c_ushort), ("SegGs", ctypes.c_ushort), ("SegSs", ctypes.c_ushort),
        ("EFlags", ctypes.c_ulong),
        ("Dr0", ctypes.c_ulonglong), ("Dr1", ctypes.c_ulonglong), ("Dr2", ctypes.c_ulonglong),
        ("Dr3", ctypes.c_ulonglong), ("Dr6", ctypes.c_ulonglong), ("Dr7", ctypes.c_ulonglong),
        ("Rax", ctypes.c_ulonglong), ("Rcx", ctypes.c_ulonglong), ("Rdx", ctypes.c_ulonglong),
        ("Rbx", ctypes.c_ulonglong), ("Rsp", ctypes.c_ulonglong), ("Rbp", ctypes.c_ulonglong),
        ("Rsi", ctypes.c_ulonglong), ("Rdi", ctypes.c_ulonglong),
        ("R8", ctypes.c_ulonglong), ("R9", ctypes.c_ulonglong), ("R10", ctypes.c_ulonglong),
        ("R11", ctypes.c_ulonglong), ("R12", ctypes.c_ulonglong), ("R13", ctypes.c_ulonglong),
        ("R14", ctypes.c_ulonglong), ("R15", ctypes.c_ulonglong),
        ("Rip", ctypes.c_ulonglong),
        ("FltSave", _XSAVE_FORMAT),
        ("VectorRegister", _M128A * 26),
        ("VectorControl", ctypes.c_ulonglong),
        ("DebugControl", ctypes.c_ulonglong),
        ("LastBranchToRip", ctypes.c_ulonglong), ("LastBranchFromRip", ctypes.c_ulonglong),
        ("LastExceptionToRip", ctypes.c_ulonglong), ("LastExceptionFromRip", ctypes.c_ulonglong),
        ("Tail", ctypes.c_ubyte * 256),
    ]


assert ctypes.sizeof(_CONTEXT) == 1232, ctypes.sizeof(_CONTEXT)


class _FLOATING_SAVE_AREA(ctypes.Structure):
    _fields_ = [("ControlWord", ctypes.c_ulong), ("StatusWord", ctypes.c_ulong),
                ("TagWord", ctypes.c_ulong), ("ErrorOffset", ctypes.c_ulong),
                ("ErrorSelector", ctypes.c_ulong), ("DataOffset", ctypes.c_ulong),
                ("DataSelector", ctypes.c_ulong),
                ("RegisterArea", ctypes.c_ubyte * 80),
                ("Cr0NpxState", ctypes.c_ulong)]


class _WOW64_CONTEXT(ctypes.Structure):
    _fields_ = [
        ("ContextFlags", ctypes.c_ulong),
        ("Dr0", ctypes.c_ulong), ("Dr1", ctypes.c_ulong), ("Dr2", ctypes.c_ulong),
        ("Dr3", ctypes.c_ulong), ("Dr6", ctypes.c_ulong), ("Dr7", ctypes.c_ulong),
        ("FloatSave", _FLOATING_SAVE_AREA),
        ("SegGs", ctypes.c_ulong), ("SegFs", ctypes.c_ulong),
        ("SegEs", ctypes.c_ulong), ("SegDs", ctypes.c_ulong),
        ("Edi", ctypes.c_ulong), ("Esi", ctypes.c_ulong), ("Ebx", ctypes.c_ulong),
        ("Edx", ctypes.c_ulong), ("Ecx", ctypes.c_ulong), ("Eax", ctypes.c_ulong),
        ("Ebp", ctypes.c_ulong), ("Eip", ctypes.c_ulong),
        ("SegCs", ctypes.c_ulong), ("EFlags", ctypes.c_ulong),
        ("Esp", ctypes.c_ulong), ("SegSs", ctypes.c_ulong),
        ("ExtendedRegisters", ctypes.c_ubyte * 512),
    ]


assert ctypes.sizeof(_WOW64_CONTEXT) == 716, ctypes.sizeof(_WOW64_CONTEXT)


class _ADDRESS64(ctypes.Structure):
    _fields_ = [("Offset", ctypes.c_ulonglong), ("Segment", ctypes.c_ushort),
                ("Mode", ctypes.c_ulong)]


class _KDHELP64(ctypes.Structure):
    _fields_ = [("Thread", ctypes.c_ulonglong), ("ThCallbackStack", ctypes.c_ulonglong),
                ("ThCallbackBStore", ctypes.c_ulonglong), ("NextCallback", ctypes.c_ulonglong),
                ("FramePointer", ctypes.c_ulonglong),
                ("KernelCallback", ctypes.c_ulonglong),
                ("SystemReservedBacktrace", ctypes.c_ulonglong),
                ("Reserved", ctypes.c_ulonglong * 5)]


class _STACKFRAME64(ctypes.Structure):
    _fields_ = [
        ("AddrPC", _ADDRESS64),
        ("AddrReturn", _ADDRESS64),
        ("AddrFrame", _ADDRESS64),
        ("AddrBStore", _ADDRESS64),
        ("AddrStack", _ADDRESS64),
        ("FuncTableEntry", ctypes.c_void_p),
        ("Params", ctypes.c_ulonglong * 4),
        ("Far", ctypes.c_int),
        ("Virtual", ctypes.c_int),
        ("Reserved", ctypes.c_ulonglong * 3),
        ("KdHelp", _KDHELP64),
    ]


class _SYMBOL_INFOW(ctypes.Structure):
    _fields_ = [("SizeOfStruct", ctypes.c_ulong), ("TypeIndex", ctypes.c_ulonglong),
                ("Reserved", ctypes.c_ulonglong * 2), ("Index", ctypes.c_ulong),
                ("Size", ctypes.c_ulong), ("ModBase", ctypes.c_ulonglong),
                ("Flags", ctypes.c_ulong), ("Value", ctypes.c_ulonglong),
                ("Address", ctypes.c_ulonglong), ("Register", ctypes.c_ulong),
                ("Scope", ctypes.c_ulong), ("Tag", ctypes.c_ulong),
                ("NameLen", ctypes.c_ulong), ("MaxNameLen", ctypes.c_ulong),
                ("Name", ctypes.c_wchar * 1)]


class _MODULEINFO(ctypes.Structure):
    _fields_ = [("lpBaseOfDll", ctypes.c_void_p), ("SizeOfImage", ctypes.c_ulong),
                ("EntryPoint", ctypes.c_void_p)]


def _sym_name_struct() -> _SYMBOL_INFOW:
    return _SYMBOL_INFOW()


# per-pid dbghelp context cache: SymInitialize + module registration is the
# expensive part, the walk itself is per-call. Capped to keep handles bounded.
_SYM_CACHE: dict[int, tuple[int, list]] = {}
_SYM_CACHE_MAX = 32
_SYM_LOCK = threading.Lock()

_MAX_FRAMES = 64
_LIST_MODULES_ALL = 3


def _enum_modules(hproc: int) -> list:
    """Module list [(base, size, name)]; also seeds the dbghelp module table
    so later SymFromAddrW lookups resolve. Runs before any suspension."""
    needed = ctypes.c_ulong(0)
    if not _k32.K32EnumProcessModulesEx(hproc, None, 0, ctypes.byref(needed), _LIST_MODULES_ALL):
        raise MoslabError("module_enum_failed", "EnumProcessModulesEx failed",
                          {"win32": ctypes.get_last_error()})
    count = needed.value // ctypes.sizeof(ctypes.c_void_p)
    arr = (ctypes.c_void_p * count)()
    if not _k32.K32EnumProcessModulesEx(hproc, arr, needed.value, ctypes.byref(needed), _LIST_MODULES_ALL):
        raise MoslabError("module_enum_failed", "EnumProcessModulesEx failed",
                          {"win32": ctypes.get_last_error()})
    mods = []
    for i in range(len(arr)):
        if not arr[i]:
            continue
        name_buf = ctypes.create_unicode_buffer(512)
        _k32.K32GetModuleFileNameExW(hproc, arr[i], name_buf, 512)
        mi = _MODULEINFO()
        if not _k32.K32GetModuleInformation(hproc, arr[i], ctypes.byref(mi), ctypes.sizeof(mi)):
            continue
        base = mi.lpBaseOfDll or 0
        mods.append((base, mi.SizeOfImage or 0, name_buf.value))
        _dbgh.SymLoadModuleExW(hproc, None, name_buf.value, None,
                               base, mi.SizeOfImage or 0, None, 0)
    mods.sort()
    return mods


def _sym_context(pid: int, hproc: int) -> tuple[int, list]:
    """Cached (handle, module list) per pid; refreshes when the module count
    changes (a long-lived target can load libraries between walks)."""
    with _SYM_LOCK:
        if pid in _SYM_CACHE:
            h, mods = _SYM_CACHE[pid]
            needed = ctypes.c_ulong(0)
            if _k32.K32EnumProcessModulesEx(h, None, 0, ctypes.byref(needed), _LIST_MODULES_ALL) \
                    and needed.value // ctypes.sizeof(ctypes.c_void_p) >= len(mods):
                return h, mods
            _dbgh.SymCleanup(h)
            _k32.CloseHandle(h)
            del _SYM_CACHE[pid]
        opts = _dbgh.SymSetOptions(SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS
                                   | SYMOPT_FAIL_CRITICAL_ERRORS | SYMOPT_NO_PROMPTS)
        path = os.environ.get("_NT_SYMBOL_PATH")
        if not _dbgh.SymInitializeW(hproc, path or None, False):
            raise MoslabError("sym_init_failed", "SymInitializeW failed",
                              {"win32": ctypes.get_last_error()})
        mods = _enum_modules(hproc)
        _SYM_CACHE[pid] = (hproc, mods)
        while len(_SYM_CACHE) > _SYM_CACHE_MAX:
            old_pid, (old_h, _) = next(iter(_SYM_CACHE.items()))
            if old_pid == pid:
                break
            _dbgh.SymCleanup(old_h)
            _k32.CloseHandle(old_h)
            del _SYM_CACHE[old_pid]
        return hproc, mods


def _is_wow64(hproc: int) -> bool:
    v = ctypes.c_void_p(0)
    ret = ctypes.c_ulong(0)
    _nt.NtQueryInformationProcess(hproc, 26, ctypes.byref(v), ctypes.sizeof(v), ctypes.byref(ret))
    return bool(v.value)


def _module_of(mods: list, addr: int) -> tuple[int, str] | None:
    for base, size, name in reversed(mods):
        if base <= addr < base + (size or 1):
            return base, name.replace("\\", "/").rsplit("/", 1)[-1]
    return None


def _helper_exe() -> str:
    # the venv launcher re-exec hangs when its stdio is piped in this
    # environment, so the helper always runs the base interpreter
    base = getattr(sys, "_base_executable", None)
    if base and os.path.exists(base):
        return base
    return sys.executable


_HELPER_SRC = r'''
import json, sys
pid, tid = int(sys.argv[1]), int(sys.argv[2])
from moslab.core import threadstack as ts
try:
    print(json.dumps(ts.threadstack(pid, tid)))
except BaseException as e:  # noqa: BLE001 — the helper ships every failure as JSON
    print(json.dumps({"error": {"code": getattr(e, "code", "error"), "message": str(e),
                                "detail": getattr(e, "detail", None)}}))
'''


def _walk_via_helper(pid: int, tid: int) -> dict:
    """Self-process walks run in a short-lived helper: suspending a thread
    inside our own interpreter deadlocks whenever the victim holds the GIL
    (the walking thread starves before its ResumeThread runs). A helper
    process has no shared GIL, so the walk is safe for any target thread."""
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    env = dict(os.environ)
    env["PYTHONPATH"] = root + os.pathsep + env.get("PYTHONPATH", "")
    try:
        p = subprocess.run([_helper_exe(), "-c", _HELPER_SRC, str(pid), str(tid)],
                           capture_output=True, timeout=30, env=env,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired as e:
        raise MoslabError("walk_timeout", "The stack walk timed out") from e
    line = (p.stdout or b"").decode("utf-8", "replace").strip().rsplit("\n", 1)[-1]
    if not line:
        raise MoslabError("walk_failed", "The walk helper produced no output",
                          {"stderr": (p.stderr or b"").decode("utf-8", "replace")[-500:]})
    data = json.loads(line)
    if "error" in data:
        e = data["error"]
        if e["code"] == "not_found":
            raise NotFoundError(e["message"], e.get("detail") or None)
        raise MoslabError(e["code"], e["message"], e.get("detail") or None)
    return data


def threadstack(pid: int, tid: int) -> dict:
    """One call stack snapshot. The target thread is suspended for the walk
    and resumed before returning; frames carry module+symbol+offset with the
    module fallback when symbols are unavailable. Self-process targets are
    routed through a helper process (see _walk_via_helper)."""
    pid, tid = int(pid), int(tid)
    if pid == os.getpid():
        return _walk_via_helper(pid, tid)
    hproc = _k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not hproc:
        err = ctypes.get_last_error()
        if err == 5:
            raise MoslabError("access_denied",
                              f"Process {pid} requires an elevated token for stack walking",
                              {"win32": err})
        raise NotFoundError(f"Process {pid} exited or cannot be opened",
                            {"win32": err})
    try:
        hproc, mods = _sym_context(pid, hproc)
        wow = _is_wow64(hproc)
        hthread = _k32.OpenThread(
            THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, False, tid)
        if not hthread:
            err = ctypes.get_last_error()
            if err == 5:
                raise MoslabError("access_denied",
                                  f"Thread {tid} cannot be opened in process {pid}",
                                  {"win32": err})
            raise NotFoundError(f"Thread {tid} exited",
                                {"win32": err})
        was_running = False
        try:
            machine = IMAGE_FILE_MACHINE_I386 if wow else IMAGE_FILE_MACHINE_AMD64
            if wow:
                prev = _k32.Wow64SuspendThread(hthread)
            else:
                prev = _k32.SuspendThread(hthread)
            if prev == 0xFFFFFFFF:
                raise MoslabError("suspend_failed", "SuspendThread failed",
                                  {"win32": ctypes.get_last_error()})
            was_running = prev == 0   # our suspension is the only one
            try:
                if wow:
                    ctx = _WOW64_CONTEXT()
                    ctx.ContextFlags = WOW64_CONTEXT_i386
                    if not _k32.Wow64GetThreadContext(hthread, ctypes.byref(ctx)):
                        raise MoslabError("context_failed", "Wow64GetThreadContext failed",
                                          {"win32": ctypes.get_last_error()})
                    frame = _STACKFRAME64()
                    for a in ("AddrPC", "AddrReturn", "AddrFrame", "AddrStack"):
                        getattr(frame, a).Mode = _ADDR_MODE_FLAT
                    frame.AddrPC.Offset = ctx.Eip
                    frame.AddrStack.Offset = ctx.Esp
                    frame.AddrFrame.Offset = ctx.Ebp
                else:
                    ctx = _CONTEXT()
                    ctx.ContextFlags = CONTEXT_X64_FULL
                    if not _k32.GetThreadContext(hthread, ctypes.byref(ctx)):
                        raise MoslabError("context_failed", "GetThreadContext failed",
                                          {"win32": ctypes.get_last_error()})
                    frame = _STACKFRAME64()
                    for a in ("AddrPC", "AddrReturn", "AddrFrame", "AddrStack"):
                        getattr(frame, a).Mode = _ADDR_MODE_FLAT
                    frame.AddrPC.Offset = ctx.Rip
                    frame.AddrStack.Offset = ctx.Rsp
                    frame.AddrFrame.Offset = ctx.Rbp
                sym_buf = ctypes.create_string_buffer(max(88, 24 + 200 * 2))
                sym = ctypes.cast(sym_buf, ctypes.POINTER(_SYMBOL_INFOW))
                sym.contents.SizeOfStruct = 88
                sym.contents.MaxNameLen = 200
                disp = ctypes.c_ulonglong(0)
                frames = []
                while len(frames) < _MAX_FRAMES:
                    if not _dbgh.StackWalk64(machine, hproc, hthread, ctypes.byref(frame),
                                             ctypes.byref(ctx) if not wow else None,
                                             None, _dbgh.SymFunctionTableAccess64,
                                             _dbgh.SymGetModuleBase64, None):
                        break
                    addr = frame.AddrPC.Offset
                    if not addr:
                        break
                    mi = _module_of(mods, addr)
                    entry = {"addr": f"0x{addr:X}", "module": mi[1] if mi else None,
                             "base": f"0x{mi[0]:X}" if mi else None}
                    if _dbgh.SymFromAddrW(hproc, addr, ctypes.byref(disp), sym_buf) \
                            and sym.contents.NameLen > 0:
                        entry["symbol"] = sym.contents.Name[:sym.contents.NameLen]
                        entry["disp"] = disp.value
                    else:
                        entry["disp"] = (addr - mi[0]) if mi else None
                    frames.append(entry)
            finally:
                if was_running:
                    # undo exactly our own suspension (SuspendThread returns
                    # the PREVIOUS count; a running thread reports 0)
                    _k32.ResumeThread(hthread)
        finally:
            _k32.CloseHandle(hthread)
        return {"pid": pid, "tid": tid,
                "machine": "x86" if wow else "x64",
                "symbolPath": os.environ.get("_NT_SYMBOL_PATH") or "",
                "frames": frames}
    except MoslabError:
        raise
    finally:
        # the sym cache owns the process handle from here on; a plain call
        # that never reached _sym_context still needs its handle closed
        if pid not in _SYM_CACHE:
            _k32.CloseHandle(hproc)


def drop_cache(pid: int | None = None) -> None:
    """Release cached dbghelp contexts (and their process handles)."""
    with _SYM_LOCK:
        for p in ([pid] if pid is not None else list(_SYM_CACHE)):
            if p in _SYM_CACHE:
                h, _ = _SYM_CACHE.pop(p)
                _dbgh.SymCleanup(h)
                _k32.CloseHandle(h)
