# -*- coding: utf-8 -*-
"""mosfault — the self-developed fault-injection driver channel.

Companion of mosfault/mosfault.c (source in the repo, MIT-ours). The .sys is
bundled with the app (our own code, no license constraint), loaded on demand
through the SCM as a kernel service and driven via DeviceIoControl on
\\\\.\\MosFault. Dangerous IOCTLs require SeShutdownPrivilege, which the
kernel checks against the calling token — the server process must be elevated
for leak / crash / hang.

Crash / hang types (mirrors mosfault.c):
    crash builtin 1..8: high IRQL kernel / buffer overflow / code overwrite /
    stack trash / high IRQL user / stack overflow / breakpoint / double free
    hang 1..3: IRP pending (caller blocks, cancel on process exit) / DPC spin
    (0x133 after watchdog) / two-mutex deadlock (two system threads leak)
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from moslab.core.apppaths import base_dir
from moslab.core.errors import MoslabError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")

# ---- ntdll: code-integrity state (testsigning check, works unelevated) ----
SystemCodeIntegrityInformation = 103
ntdll.NtQuerySystemInformation.argtypes = (
    wt.ULONG, ctypes.c_void_p, wt.ULONG, ctypes.POINTER(wt.ULONG))
ntdll.NtQuerySystemInformation.restype = wt.ULONG

kernel32.CreateFileW.argtypes = (wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.c_void_p,
                                 wt.DWORD, wt.DWORD, wt.HANDLE)
kernel32.CreateFileW.restype = wt.HANDLE
kernel32.DeviceIoControl.argtypes = (wt.HANDLE, wt.DWORD, ctypes.c_void_p, wt.DWORD,
                                     ctypes.c_void_p, wt.DWORD,
                                     ctypes.POINTER(wt.DWORD), ctypes.c_void_p)
kernel32.DeviceIoControl.restype = wt.BOOL
kernel32.CloseHandle.argtypes = (wt.HANDLE,)
kernel32.CloseHandle.restype = wt.BOOL

advapi32.OpenSCManagerW.argtypes = (wt.LPCWSTR, wt.LPCWSTR, wt.DWORD)
advapi32.OpenSCManagerW.restype = wt.HANDLE
advapi32.CreateServiceW.argtypes = (wt.HANDLE, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                                    wt.DWORD, wt.DWORD, wt.DWORD, wt.LPCWSTR,
                                    wt.LPCWSTR, ctypes.POINTER(wt.DWORD),
                                    wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR)
advapi32.CreateServiceW.restype = wt.HANDLE
advapi32.OpenServiceW.argtypes = (wt.HANDLE, wt.LPCWSTR, wt.DWORD)
advapi32.OpenServiceW.restype = wt.HANDLE
advapi32.StartServiceW.argtypes = (wt.HANDLE, wt.DWORD, ctypes.c_void_p)
advapi32.StartServiceW.restype = wt.BOOL
advapi32.ControlService.argtypes = (wt.HANDLE, wt.DWORD, ctypes.c_void_p)
advapi32.ControlService.restype = wt.BOOL
advapi32.DeleteService.argtypes = (wt.HANDLE,)
advapi32.DeleteService.restype = wt.BOOL
advapi32.CloseServiceHandle.argtypes = (wt.HANDLE,)
advapi32.CloseServiceHandle.restype = wt.BOOL
advapi32.QueryServiceStatus.argtypes = (wt.HANDLE, ctypes.c_void_p)
advapi32.QueryServiceStatus.restype = wt.BOOL

GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
SC_MANAGER_ALL_ACCESS = 0xF003F
SERVICE_ALL_ACCESS = 0xF01FF
SERVICE_KERNEL_DRIVER = 1
SERVICE_DEMAND_START = 3
SERVICE_STOP = 0x20
DELETE = 0x10000
SERVICE_QUERY_STATUS = 4
SERVICE_RUNNING = 4
SERVICE_STOPPED = 1
SERVICE_CONTROL_STOP = 1
OPEN_EXISTING = 3
INVALID_HANDLE_VALUE = wt.HANDLE(-1).value or -1

IOCTL_VERSION = 0x80002000      # CTL_CODE(0x8000, 0x800, METHOD_BUFFERED, ANY)
IOCTL_CRASH_CODE = 0x80002004
IOCTL_CRASH_BUILTIN = 0x80002008
IOCTL_HANG = 0x8000200C
IOCTL_LEAK_START = 0x80002010
IOCTL_LEAK_STOP = 0x80002014

SERVICE_NAME = "MosFault"
DEVICE_PATH = "\\\\.\\MosFault"
VERSION_MAGIC = 0x46534F4D

SYS_NAME = "mosfault.sys"


def _sys_candidates() -> list[Path]:
    root = Path(base_dir())
    return [
        root / "mosfault" / "build" / SYS_NAME,          # dev build output
        root / "moslab" / "resources" / SYS_NAME,        # packaged copy
        root / "src" / "moslab" / "resources" / SYS_NAME,  # fspack dist layout
    ]


def sys_path() -> Path | None:
    for p in _sys_candidates():
        if p.is_file():
            return p
    return None


def testsigning_enabled() -> bool:
    """Code-integrity query: True when test-signed drivers may load."""
    class CI(ctypes.Structure):
        _fields_ = [("Length", wt.ULONG), ("Options", wt.ULONG)]
    ci = CI(ctypes.sizeof(CI), 0)
    ret = wt.ULONG(0)
    rc = ntdll.NtQuerySystemInformation(SystemCodeIntegrityInformation,
                                        ctypes.byref(ci), ctypes.sizeof(ci),
                                        ctypes.byref(ret))
    if rc != 0:
        return False
    return bool(ci.Options & 0x2)      # CODEINTEGRITY_OPTION_TESTSIGN


def _scm(opener):
    h = advapi32.OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
    if not h:
        err = ctypes.get_last_error()
        raise MoslabError("scm_failed", "OpenSCManager failed", {"win32": err})
    try:
        return opener(h)
    finally:
        advapi32.CloseServiceHandle(h)


def _svc_status(hsvc: wt.HANDLE) -> dict[str, Any]:
    class SERVICE_STATUS(ctypes.Structure):
        _fields_ = [("dwServiceType", wt.DWORD), ("dwCurrentState", wt.DWORD),
                    ("dwControlsAccepted", wt.DWORD), ("dwWin32ExitCode", wt.DWORD),
                    ("dwServiceSpecificExitCode", wt.DWORD), ("dwCheckPoint", wt.DWORD),
                    ("dwWaitHint", wt.DWORD)]
    s = SERVICE_STATUS()
    advapi32.QueryServiceStatus(hsvc, ctypes.byref(s))
    return {"exists": True, "running": s.dwCurrentState == SERVICE_RUNNING,
            "state": s.dwCurrentState}


def service_state() -> dict[str, Any]:
    def op(hscm):
        h = advapi32.OpenServiceW(hscm, SERVICE_NAME, SERVICE_QUERY_STATUS)
        if not h:
            return {"exists": False, "running": False}
        try:
            return _svc_status(h)
        finally:
            advapi32.CloseServiceHandle(h)
    # query needs connect rights only: works for a non-admin token
    h = advapi32.OpenSCManagerW(None, None, 0x1)   # SC_MANAGER_CONNECT
    if not h:
        return {"exists": False, "running": False}
    try:
        return op(h)
    finally:
        advapi32.CloseServiceHandle(h)


def install() -> dict[str, Any]:
    """Create + start the kernel service pointing at the bundled mosfault.sys."""
    sysp = sys_path()
    if not sysp:
        raise MoslabError("mosfault_sys_missing",
                          "mosfault.sys not found in the app layout", {})
    if not testsigning_enabled():
        raise MoslabError("testsigning_off",
                          "test signing is off; the driver cannot load (bcdedit "
                          "/set testsigning on, then reboot)", {})

    def op(hscm):
        h = advapi32.OpenServiceW(hscm, SERVICE_NAME, SERVICE_ALL_ACCESS)
        if not h:
            h = advapi32.CreateServiceW(hscm, SERVICE_NAME, "MOSLab MosFault",
                                        SERVICE_ALL_ACCESS, SERVICE_KERNEL_DRIVER,
                                        SERVICE_DEMAND_START, SERVICE_DEMAND_START,
                                        str(sysp), None, None, None, None, None)
            if not h:
                raise MoslabError("service_create_failed", "CreateService failed",
                                  {"win32": ctypes.get_last_error()})
        try:
            if not advapi32.StartServiceW(h, 0, None):
                err = ctypes.get_last_error()
                if err != 5 and err != 1073:   # not access-denied / not already-running
                    raise MoslabError("service_start_failed", "StartService failed",
                                      {"win32": err})
            return {"installed": True, **_svc_status(h)}
        finally:
            advapi32.CloseServiceHandle(h)
    return _scm(op)


def remove() -> dict[str, Any]:
    def op(hscm):
        h = advapi32.OpenServiceW(hscm, SERVICE_NAME, SERVICE_STOP | DELETE)
        if not h:
            return {"removed": False, "exists": False}
        try:
            advapi32.ControlService(h, SERVICE_CONTROL_STOP, ctypes.byref(_SERVICE_STATUS()))
            advapi32.DeleteService(h)
            return {"removed": True}
        finally:
            advapi32.CloseServiceHandle(h)
    return _scm(op)


def state() -> dict[str, Any]:
    sysp = sys_path()
    out: dict[str, Any] = {
        "sys_found": bool(sysp),
        "sys_path": str(sysp) if sysp else None,
        "testsigning": testsigning_enabled(),
        "service": service_state(),
        "device": False,
        "magic": 0,
        "leakRunning": False,
        "leakBytes": 0,
        "hangPending": 0,
    }
    try:
        out.update(_query_device())
        out["device"] = True
    except MoslabError as e:
        if e.code != "device_open_failed":
            raise
    return out


def _open_device() -> wt.HANDLE:
    h = kernel32.CreateFileW(DEVICE_PATH, GENERIC_READ | GENERIC_WRITE, 0, None,
                             OPEN_EXISTING, 0, None)
    if h == INVALID_HANDLE_VALUE:
        raise MoslabError("device_open_failed",
                          "\\\\.\\MosFault not available (driver not loaded?)",
                          {"win32": ctypes.get_last_error()})
    return h


def _query_device() -> dict[str, Any]:
    h = _open_device()
    try:
        buf = ctypes.create_string_buffer(24)
        ret = wt.DWORD(0)
        if not kernel32.DeviceIoControl(h, IOCTL_VERSION, None, 0, buf, 24,
                                        ctypes.byref(ret), None):
            raise MoslabError("device_query_failed", "DeviceIoControl failed",
                              {"win32": ctypes.get_last_error()})
        magic, ver, running, pending, bytes_ = struct.unpack("<IIIIQ", buf.raw[:24])
        return {"magic": magic, "version": ver, "leakRunning": bool(running),
                "leakBytes": bytes_, "hangPending": pending}
    finally:
        kernel32.CloseHandle(h)


def _ioctl(code: int, payload: bytes = b"", outsize: int = 0) -> bytes:
    h = _open_device()
    try:
        obuf = ctypes.create_string_buffer(max(outsize, 1))
        ret = wt.DWORD(0)
        ok = kernel32.DeviceIoControl(h, code, payload, len(payload), obuf,
                                      max(outsize, 1), ctypes.byref(ret), None)
        if not ok:
            err = ctypes.get_last_error()
            if err == 5:      # access denied = non-admin token
                raise MoslabError("not_elevated",
                                  "the driver requires an admin token", {})
            if err == 170:    # ERROR_BUSY
                raise MoslabError("leak_busy", "a leak run is already active", {})
            raise MoslabError("ioctl_failed", "DeviceIoControl failed",
                              {"win32": err, "ioctl": hex(code)})
        return obuf.raw[:ret.value]
    finally:
        kernel32.CloseHandle(h)


def leak_start(kind: int, rate_kb_s: int, duration_s: int) -> dict[str, Any]:
    payload = struct.pack("<III", 1 if kind == 2 else 0,
                          max(1, min(int(rate_kb_s), 1 << 30)),
                          max(0, min(int(duration_s), 86400)))
    _ioctl(IOCTL_LEAK_START, payload)
    return {"started": True, **_query_device()}


def leak_stop() -> dict[str, Any]:
    _ioctl(IOCTL_LEAK_STOP)
    return {"stopped": True, **_query_device()}


def crash_builtin(crash_type: int) -> dict[str, Any]:
    if crash_type not in range(1, 9):
        raise MoslabError("bad_crash_type", "builtin crash type must be 1..8",
                          {"type": crash_type})
    _ioctl(IOCTL_CRASH_BUILTIN, struct.pack("<I", crash_type))
    return {"triggered": True, "type": crash_type}   # unreachable on success


def crash_code(code: int, p1: int = 0, p2: int = 0, p3: int = 0, p4: int = 0) -> dict[str, Any]:
    if not (0 < code <= 0xFFFF):
        raise MoslabError("bad_crash_type", "bugcheck code must be 0x0001-0xFFFF",
                          {"code": code})
    _ioctl(IOCTL_CRASH_CODE, struct.pack("<QQQQQ", code, p1, p2, p3, p4))
    return {"triggered": True, "code": code}


def hang(hang_type: int) -> dict[str, Any]:
    if hang_type not in (1, 2, 3):
        raise MoslabError("bad_hang_type", "hang type must be 1..3",
                          {"type": hang_type})
    if hang_type == 1:
        # the calling thread blocks forever: do it in a throwaway child so the
        # server survives; killing the child cancels the IRP
        _start_hang_child()
        return {"triggered": True, "type": 1, "child": "spawned"}
    _ioctl(IOCTL_HANG, struct.pack("<I", hang_type))
    return {"triggered": True, "type": hang_type}


_hang_proc: subprocess.Popen | None = None
_hang_lock = threading.Lock()


def _start_hang_child() -> None:
    global _hang_proc
    # throwaway child opens \\.\\MosFault and issues the IRP-pend hang ioctl;
    # argtypes are mandatory on x64 or the 64-bit handle gets truncated to int
    code = (
        "import ctypes;"
        "k=ctypes.WinDLL('kernel32');"
        "k.CreateFileW.argtypes=(ctypes.c_wchar_p,ctypes.c_uint32,ctypes.c_uint32,"
        "ctypes.c_void_p,ctypes.c_uint32,ctypes.c_uint32,ctypes.c_void_p);"
        "k.CreateFileW.restype=ctypes.c_void_p;"
        "k.DeviceIoControl.argtypes=(ctypes.c_void_p,ctypes.c_uint32,ctypes.c_void_p,"
        "ctypes.c_uint32,ctypes.c_void_p,ctypes.c_uint32,ctypes.POINTER(ctypes.c_uint32),"
        "ctypes.c_void_p);"
        "h=k.CreateFileW('\\\\\\\\.\\\\MosFault',0xC0000000,0,None,3,0,None);"
        "assert h and h != 0xFFFFFFFFFFFFFFFF;"
        "b=(1).to_bytes(4,'little');"
        "r=ctypes.c_uint32(0);"
        "k.DeviceIoControl(h,0x8000200C,b,4,None,0,ctypes.byref(r),None)"
    )
    proc = subprocess.Popen([sys.executable, "-c", code],
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    with _hang_lock:
        _hang_proc = proc


def hang_child_status() -> dict[str, Any]:
    with _hang_lock:
        proc = _hang_proc
    if proc is None:
        return {"running": False}
    return {"running": proc.poll() is None, "pid": proc.pid}


def hang_child_kill() -> dict[str, Any]:
    with _hang_lock:
        proc = _hang_proc
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    return {"killed": True}


# ---- per-machine driver setup (cert / signing / testsigning, UAC channel) ----

SETUP_CERT_CN = "moslab-mosfault-test"
SETUP_SCRIPT_NAME = "setup-admin.ps1"

shell32 = ctypes.WinDLL("shell32")
shell32.ShellExecuteW.argtypes = (wt.HWND, wt.LPCWSTR, wt.LPCWSTR, wt.LPCWSTR,
                                  wt.LPCWSTR, ctypes.c_int)
shell32.ShellExecuteW.restype = wt.HINSTANCE

_setup_lock = threading.Lock()
_setup_run: dict[str, Any] = {"running": False, "result": None}

# cert-store / signature probes spawn a PowerShell child each; cache them so
# a frontend poll loop never re-runs those (TTL 10 s, invalidated on setup runs)
_probe_lock = threading.Lock()
_probe_cache: dict[str, Any] = {"ts": 0.0, "stores": None, "sig": None}


def _probes() -> tuple[dict[str, bool], str]:
    with _probe_lock:
        if _probe_cache["stores"] is not None and time.time() - _probe_cache["ts"] < 10:
            return _probe_cache["stores"], _probe_cache["sig"]
    stores = _cert_trusted()
    sig = _sys_signature()
    with _probe_lock:
        _probe_cache.update(ts=time.time(), stores=stores, sig=sig)
        return stores, sig


def _probes_invalidate() -> None:
    with _probe_lock:
        _probe_cache.update(ts=0.0, stores=None, sig=None)


def _script_candidates() -> list[Path]:
    root = Path(base_dir())
    return [
        root / "mosfault" / SETUP_SCRIPT_NAME,           # dev layout
        root / "moslab" / "resources" / SETUP_SCRIPT_NAME,  # packaged copy
        root / "src" / "moslab" / "resources" / SETUP_SCRIPT_NAME,  # fspack dist
    ]


def setup_script_path() -> Path | None:
    for p in _script_candidates():
        if p.is_file():
            return p
    return None


def _is_elevated() -> bool:
    class TOKEN_ELEVATION(ctypes.Structure):
        _fields_ = [("TokenIsElevated", wt.ULONG)]
    advapi32.OpenProcessToken.argtypes = (wt.HANDLE, wt.DWORD,
                                          ctypes.POINTER(wt.HANDLE))
    advapi32.OpenProcessToken.restype = wt.BOOL
    advapi32.GetTokenInformation.argtypes = (wt.HANDLE, ctypes.c_int,
                                             ctypes.c_void_p, wt.DWORD,
                                             ctypes.POINTER(wt.DWORD))
    advapi32.GetTokenInformation.restype = wt.BOOL
    htok = wt.HANDLE()
    if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), 0x8,
                                     ctypes.byref(htok)):  # TOKEN_QUERY
        return False
    try:
        elev = TOKEN_ELEVATION()
        ret = wt.DWORD(0)
        if not advapi32.GetTokenInformation(htok, 20,  # TokenElevationType
                                            ctypes.byref(elev),
                                            ctypes.sizeof(elev),
                                            ctypes.byref(ret)):
            return False
        return elev.TokenIsElevated != 0
    finally:
        kernel32.CloseHandle(htok)


def _cert_trusted() -> dict[str, bool]:
    """Probe LocalMachine Root / TrustedPublisher for our test cert."""
    out = {}
    for store in ("Root", "TrustedPublisher"):
        found = False
        try:
            ps = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"(Get-ChildItem Cert:\\LocalMachine\\{store} | Where-Object "
                 f"Subject -like '*{SETUP_CERT_CN}*' | Measure-Object).Count"],
                capture_output=True, text=True, timeout=30,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            found = ps.returncode == 0 and ps.stdout.strip() not in ("", "0")
        except (OSError, subprocess.TimeoutExpired):
            pass
        out[store] = found
    return out


def _sys_signature() -> str:
    """Authenticode status of the bundled driver via PowerShell."""
    sysp = sys_path()
    if not sysp:
        return "no_sys"
    try:
        ps = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             f"(Get-AuthenticodeSignature '{sysp}').Status.ToString()"],
            capture_output=True, text=True, timeout=30,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if ps.returncode == 0 and ps.stdout.strip():
            return ps.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return "unknown"


def setup_state() -> dict[str, Any]:
    with _setup_lock:
        run = dict(_setup_run)
    stores, sig = _probes()
    return {
        "elevated": _is_elevated(),
        "script_found": bool(setup_script_path()),
        "sys_found": bool(sys_path()),
        "testsigning": testsigning_enabled(),
        "cert_root": stores["Root"],
        "cert_trusted_publisher": stores["TrustedPublisher"],
        "signature": sig,
        "setup_running": run["running"],
        "setup_result": run["result"],
    }


def run_setup() -> dict[str, Any]:
    """Launch setup-admin.ps1 through a UAC prompt and track its result.

    ShellExecuteW "runas" shows the UAC dialog on the interactive desktop;
    the wait happens in a daemon thread so the HTTP request never blocks.
    """
    global _setup_run
    with _setup_lock:
        if _setup_run["running"]:
            return {"started": False, "busy": True}
        _setup_run = {"running": True, "result": None}

    def worker() -> None:
        global _setup_run
        result: dict[str, Any] = {}
        try:
            script = setup_script_path()
            sysp = sys_path()
            if not script or not sysp:
                result = {"ok": False, "error": "missing_script_or_sys"}
                return
            result_path = Path(os.environ.get("TEMP", ".")) / "mosfault-setup-result.json"
            try:
                result_path.unlink(missing_ok=True)
            except OSError:
                pass
            args = (
                f'-NoProfile -ExecutionPolicy Bypass -File "{script}" '
                f'-SysPath "{sysp}" -ResultPath "{result_path}"'
            )
            _probes_invalidate()
            code = shell32.ShellExecuteW(None, "runas", "powershell.exe",
                                         args, None, 1) or 0  # SW_SHOWNORMAL
            if code <= 32:
                result = {"ok": False, "error": "uac_declined" if code == 5
                          else "launch_failed", "code": int(code)}
                return
            # bounded wait for the elevated script to write its result file
            for _ in range(180):        # 180 x 1 s
                try:
                    if result_path.is_file():
                        import json
                        result = json.loads(
                            result_path.read_text(encoding="utf-8-sig"))
                        return
                except (OSError, ValueError):
                    pass
                time.sleep(1)
            result = {"ok": False, "error": "timeout"}
        except Exception as exc:        # never let the tracker thread die silent
            result = {"ok": False, "error": "internal", "detail": str(exc)}
        finally:
            _probes_invalidate()
            with _setup_lock:
                _setup_run = {"running": False, "result": result}

    threading.Thread(target=worker, daemon=True,
                     name="mosfault-setup").start()
    return {"started": True}
