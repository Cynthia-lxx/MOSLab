# -*- coding: utf-8 -*-
"""Elevated restart: relaunch this server through UAC.

The replacement is started with ShellExecuteW's "runas" verb, re-running the
same entry (script + argv) with the same interpreter plus `--wait-pid <pid>`.
The child waits for the parent to exit before binding the port — Windows
servers with SO_REUSEADDR can silently double-bind and split connections
between the old and the new instance.
"""
from __future__ import annotations

import ctypes
import os
import subprocess
import sys
import time
from ctypes import wintypes

from moslab.core.errors import MoslabError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)

kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel32.CloseHandle.restype = wintypes.BOOL
shell32.ShellExecuteW.argtypes = (
    wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
    wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_int)
shell32.ShellExecuteW.restype = ctypes.c_void_p
shell32.IsUserAnAdmin.argtypes = ()
shell32.IsUserAnAdmin.restype = wintypes.BOOL

kernel32.GetCurrentProcessId.argtypes = ()
kernel32.GetCurrentProcessId.restype = wintypes.DWORD

SYNCHRONIZE = 0x00100000
SW_SHOWNORMAL = 1
SE_ERR_MIN = 33                 # ShellExecute returns > 32 on success
ERROR_CANCELLED = 1223
WAIT_OBJECT_0 = 0               # handle signaled: the process has terminated
WAIT_TIMEOUT = 0x102
GUI_MODE_FLAG = "--gui"


def is_admin() -> bool:
    """Whether this process holds an elevated token."""
    return bool(shell32.IsUserAnAdmin())


def wait_pid_exit(pid: int, timeout_s: float) -> bool:
    """True once the process is gone (or was never there); False on timeout.
    Waits on the process object itself: a terminated process whose handle
    count lingers (parent references etc.) is still signaled."""
    deadline = time.monotonic() + timeout_s
    while True:
        h = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not h:
            return True         # gone, or invisible to this token: gone enough
        wait_ms = max(0, int((deadline - time.monotonic()) * 1000))
        rc = kernel32.WaitForSingleObject(h, wait_ms)
        kernel32.CloseHandle(h)
        if rc == WAIT_OBJECT_0:
            return True
        if rc in (WAIT_TIMEOUT, 0xFFFFFFFF):   # timeout or wait failure
            return False


def _project_root() -> str:
    # .../moslab/core/elevate.py -> project root (main.py lives there)
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _venv_root() -> str | None:
    """The venv this process runs from, when discoverable. sys.prefix marks it
    directly; a re-exec'd base interpreter (uv trampoline relaunch, seen live:
    process image C:\\Python312\\python.exe) only carries the venv through
    sys.path, so walk that for pyvenv.cfg too. Without this the replacement
    would resolve to the bare base interpreter, which cannot import the
    third-party deps (webview / uvicorn) — the elevated child would die
    silently right after UAC and nothing visible would happen."""
    if os.path.normcase(sys.prefix) != os.path.normcase(getattr(sys, "base_prefix", sys.prefix)):
        return sys.prefix
    for entry in sys.path:
        if entry and os.path.basename(entry).lower() == "site-packages":
            root = os.path.dirname(os.path.dirname(entry))   # .venv/Lib/site-packages -> .venv
            if os.path.isfile(os.path.join(root, "pyvenv.cfg")):
                return root
    return None


def _interpreter_target(gui_mode: bool) -> str:
    """Interpreter for the elevated replacement. The venv interpreter is
    preferred whenever the venv is discoverable; GUI relaunches use the
    console-less flavor so no terminal flashes over the new window."""
    root = _venv_root()
    if root:
        candidate = os.path.join(root, "Scripts", "pythonw.exe" if gui_mode else "python.exe")
        if os.path.isfile(candidate):
            return candidate
        return sys.executable
    if gui_mode:
        sibling = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        if os.path.basename(sys.executable).lower() == "python.exe" and os.path.isfile(sibling):
            return sibling
    return sys.executable


def _replacement_params(wait_pid: int) -> tuple[str, str]:
    """(target, parameters) for the elevated relaunch of the current entry."""
    argv_extra = sys.argv[1:] + ["--wait-pid", str(wait_pid), "--no-browser"]
    if getattr(sys, "frozen", False):
        return sys.executable, subprocess.list2cmdline(argv_extra)
    script = os.path.abspath(sys.argv[0])
    if not os.path.isfile(script):
        fallback = os.path.join(_project_root(), os.path.basename(sys.argv[0]))
        if os.path.isfile(fallback):     # relative argv[0] + changed cwd (dev launcher)
            script = fallback
    target = _interpreter_target(GUI_MODE_FLAG in sys.argv)
    return target, subprocess.list2cmdline([script] + argv_extra)


def spawn_elevated(wait_pid: int | None = None) -> None:
    """Relaunch the current entry elevated — server mode and the GUI client
    alike (the child re-enters main.py and honors the --wait-pid handshake;
    in GUI mode the replacement opens its own window once this one exits).
    Raises on a declined request."""
    if wait_pid is None:
        wait_pid = os.getpid()
    target, params = _replacement_params(wait_pid)
    ret = shell32.ShellExecuteW(None, "runas", target, params, os.getcwd(), SW_SHOWNORMAL)
    if not ret or ret < SE_ERR_MIN:
        err = ctypes.get_last_error()
        code = "elevation_declined" if err == ERROR_CANCELLED else "elevation_failed"
        raise MoslabError(code, "The elevation request was not confirmed",
                          {"win32": err, "shell": ret or 0})
