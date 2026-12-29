# -*- coding: utf-8 -*-
"""NotMyFault wrapper: locate the user-provided console tool and drive its
safe subcommands.

NotMyFault (NMF) is freeware whose license forbids redistribution, so MOSLab
never bundles it; the user installs it themselves and this module just finds
notmyfaultc64.exe (or notmyfaultc.exe) and runs it. Detection is a cheap
existence check over the override path, PATH and the dev-machine Refs copy.
The crash / hang / bugcheck subcommands bugcheck the machine; they are only
reachable through the API module which requires an admin token and explicit
confirmation, and the leak subcommand keeps allocating pool until reboot (the
leaked pages are never freed by design), both facts the frontend must surface
via armConfirm.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from moslab.core.apppaths import base_dir
from moslab.core.errors import MoslabError
from moslab.core.addrspace import _version_fields

_OVERRIDE_FILE = Path(base_dir()) / "data" / "crashlab.json"

EXE_CANDIDATES = ("notmyfaultc64.exe", "notmyfaultc.exe")

CRASH_TYPES = {  # documented CLI ids (help text), 0x01-0x0B
    0x01: "High IRQL fault (Kernel-mode)",
    0x02: "Buffer overflow",
    0x03: "Code overwrite",
    0x04: "Stack trash",
    0x05: "High IRQL fault (User-mode)",
    0x06: "Stack overflow",
    0x07: "Hardcoded breakpoint",
    0x08: "Double Free",
    0x09: "Trigger HAL Timer Watchdog",
    0x0A: "Secure Kernel initiated",
    0x0B: "Hypervisor initiated",
}
HANG_TYPES = {0x01: "Hang with IRP", 0x02: "Hang with DPC", 0x03: "Deadlock"}

_leak_lock = threading.Lock()
_leak_proc: subprocess.Popen | None = None
_leak_started: float = 0.0
_leak_args: list[str] = []
_leak_out: list[str] = []

# ring log of every CLI invocation (args, pid, exit code, output tail) so a
# trigger that did NOT bugcheck the machine leaves evidence of why
_cli_log: list[dict[str, Any]] = []
_cli_log_lock = threading.Lock()


def _log_cli(entry: dict[str, Any]) -> None:
    entry["time"] = time.strftime("%H:%M:%S")
    with _cli_log_lock:
        _cli_log.append(entry)
        del _cli_log[:-40]


def cli_log() -> list[dict[str, Any]]:
    with _cli_log_lock:
        return [dict(e) for e in _cli_log]


def log_refusal(kind: str, detail: str) -> None:
    """Record a trigger the API layer refused before any CLI spawn."""
    _log_cli({"args": [f"/{kind}"], "pid": None, "exit_code": "refused",
              "output": [detail]})


def _candidate_dirs(override: str | None) -> list[str]:
    dirs: list[str] = []
    if override and os.path.isdir(override):
        dirs.append(override)
    dirs.append(os.path.dirname(shutil.which(EXE_CANDIDATES[0]) or "") or "")
    # dev checkout copy (never shipped; the release package relies on PATH/override)
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    dirs.append(os.path.join(root, "Refs", "SysInternals", "Binaries", "NotMyFault"))
    dirs.append(os.getcwd())
    return [d for d in dict.fromkeys(dirs) if d]


def _candidate_dirs(override: str | None) -> list[str]:
    dirs: list[str] = []
    if override and os.path.isdir(override):
        dirs.append(override)
    dirs.append(os.path.dirname(shutil.which(EXE_CANDIDATES[0]) or "") or "")
    # dev checkout copies (never shipped; the release package relies on
    # PATH/override). The 4.2 dir comes first: the 4.6 Rust rewrite broke
    # the console tool, so the pre-Rust build is preferred when present.
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    bins = os.path.join(root, "Refs", "SysInternals", "Binaries")
    dirs.append(os.path.join(bins, "NotMyFault-4.2"))
    dirs.append(os.path.join(bins, "NotMyFault"))
    dirs.append(os.getcwd())
    return [d for d in dict.fromkeys(dirs) if d]


def _find_exe() -> str | None:
    override = _override_path()
    hits: list[str] = []
    for d in _candidate_dirs(override):
        for name in EXE_CANDIDATES:
            p = os.path.join(d, name)
            if os.path.isfile(p):
                hits.append(p)
    for name in EXE_CANDIDATES:
        w = shutil.which(name)
        if w:
            hits.append(w)
    if len(hits) > 1:
        # prefer an unbroken console build (4.6+ always prints usage)
        unbroken = [p for p in hits
                    if not _cli_broken(_version_fields(p).get("FileVersion", ""))]
        return unbroken[0] if unbroken else hits[0]
    return hits[0] if hits else None


def _override_path() -> str | None:
    """A directory override persisted in the data/crashlab.json sidecar."""
    try:
        d = json.loads(_OVERRIDE_FILE.read_text("utf-8")).get("nmf_dir")
    except (OSError, ValueError):
        return None
    return d if d and os.path.isdir(d) else None


def set_override_dir(d: str) -> dict[str, Any]:
    _OVERRIDE_FILE.parent.mkdir(parents=True, exist_ok=True)
    _OVERRIDE_FILE.write_text(json.dumps({"nmf_dir": d}, ensure_ascii=False), "utf-8")
    return detect()


def _cli_broken(ver: str) -> bool:
    """The 4.6 Rust rewrite regressed the console tool: crash / hang / leak
    always print usage and exit (observed here regardless of elevation,
    matches the 2026-09 Microsoft Q&A report); only /getdumptype works.
    Version strings are not numerically comparable across the old scheme
    (4.21 is old, 4.60 is the rewrite), so match known prefixes instead."""
    return ver.startswith(("4.6", "5.", "6."))


def _crash_max(ver: str) -> int:
    # crash types 0x09-0x0B arrived in v4.4; older builds cap at 0x08
    return 11 if ver.startswith(("4.4", "4.5", "4.6", "5.", "6.")) else 8


def detect() -> dict[str, Any]:
    path = _find_exe()
    out: dict[str, Any] = {"found": bool(path)}
    if path:
        out["path"] = path
        ver = _version_fields(path).get("FileVersion", "")
        out["version"] = ver
        out["cli_broken"] = _cli_broken(ver)
        out["crash_max"] = _crash_max(ver)
    return out





def _require_exe() -> str:
    p = _find_exe()
    if not p:
        raise MoslabError("nmf_missing",
                          "notmyfaultc.exe not found; install NotMyFault and set its directory",
                          {"candidates": list(EXE_CANDIDATES)})
    return p


def _popen(args: list[str]) -> subprocess.Popen:
    return subprocess.Popen(
        args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL, text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _reader(proc: subprocess.Popen) -> None:
    try:
        for line in proc.stdout or ():
            with _leak_lock:
                _leak_out.append(line.rstrip())
                del _leak_out[:-50]     # keep the tail
    except Exception:
        pass


def leak_status() -> dict[str, Any]:
    with _leak_lock:
        proc = _leak_proc
        running = proc is not None and proc.poll() is None
        out: dict[str, Any] = {
            "running": running,
            "pid": proc.pid if proc else None,
            "elapsed_s": round(time.monotonic() - _leak_started, 1) if proc else None,
            "exit_code": proc.poll() if proc else None,
            "args": _leak_args,
            "output": list(_leak_out[-12:]),
        }
    return out


def start_leak(kind: int, rate: str, duration: int) -> dict[str, Any]:
    """Run `notmyfaultc /leak N /rate R /duration D`. Leaked pool stays
    allocated until reboot; stopping the process only stops further growth."""
    global _leak_proc, _leak_started, _leak_args, _leak_out
    exe = _require_exe()
    if kind not in (1, 2):
        raise MoslabError("bad_leak_kind", "leak kind is 1 (paged) or 2 (nonpaged)",
                          {"kind": kind})
    r = str(rate).strip().lower()
    if not (r.isdigit() or (r[:-1].isdigit() and r[-1:] in ("m", "g", "t"))):
        raise MoslabError("bad_rate", "rate must be a number, optionally with m/g/t suffix",
                          {"rate": rate})
    rate = r
    duration = max(1, min(int(duration), 3600))
    with _leak_lock:
        if _leak_proc and _leak_proc.poll() is None:
            raise MoslabError("leak_busy", "a leak run is already active",
                              {"pid": _leak_proc.pid})
        args = [exe, "/leak", str(kind), "/rate", rate, "/duration", str(duration)]
        try:
            proc = _popen(args)
        except OSError as e:
            _log_cli({"args": args[1:], "pid": None, "exit_code": "refused",
                      "output": [f"spawn failed: {e}"]})
            raise MoslabError("nmf_elevation_required",
                              "this NotMyFault build requires an elevated server") from e
        _leak_proc, _leak_started, _leak_args, _leak_out = proc, time.monotonic(), args, []
        threading.Thread(target=_reader, args=(proc,), daemon=True).start()
    return leak_status()


def stop_leak() -> dict[str, Any]:
    with _leak_lock:
        proc = _leak_proc
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    return leak_status()


def _run_exclusive(args: list[str]) -> str:
    exe = _require_exe()
    try:
        proc = _popen([exe] + args)
    except OSError as e:
        raise MoslabError("nmf_elevation_required",
                          "this NotMyFault build requires an elevated server") from e
    entry: dict[str, Any] = {"args": args, "pid": proc.pid, "exit_code": None, "output": []}
    _log_cli(entry)
    try:
        out, _ = proc.communicate(timeout=20)
    except subprocess.TimeoutExpired:
        proc.kill()
        out, _ = proc.communicate()
        entry["timeout"] = True
    entry["exit_code"] = proc.returncode
    entry["output"] = (out or "").strip().splitlines()[-6:]
    return out or ""


def get_dump_type_text() -> dict[str, Any]:
    return {"text": _run_exclusive(["/getdumptype"]).strip()}


def _spawn_tracked(args: list[str]) -> dict[str, Any]:
    """Spawn a fire-and-forget CLI trigger, but keep watching it: if the tool
    exits instead of bugchecking the machine its output and exit code land in
    the CLI log for the frontend to show."""
    try:
        proc = _popen(args)
    except OSError as e:
        # pre-4.6 builds carry a requireAdministrator manifest: CreateProcess
        # fails with WinError 740 from a non-elevated server
        _log_cli({"args": args[1:], "pid": None, "exit_code": "refused",
                  "output": [f"spawn failed: {e}"]})
        raise MoslabError("nmf_elevation_required",
                          "this NotMyFault build requires an elevated server") from e
    tail = args[1:]
    entry: dict[str, Any] = {"args": tail, "pid": proc.pid, "exit_code": None, "output": []}
    _log_cli(entry)

    def watch() -> None:
        try:
            out, _ = proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
            entry["timeout"] = True
        entry["exit_code"] = proc.returncode
        entry["output"] = (out or "").strip().splitlines()[-6:]

    threading.Thread(target=watch, daemon=True).start()
    return entry


def run_crash(crash_type: int) -> dict[str, Any]:
    """Trigger a real bugcheck. This machine (and this server) goes down."""
    if crash_type not in CRASH_TYPES:
        raise MoslabError("bad_crash_type", f"crash type must be 0x01-0x0B",
                          {"type": crash_type})
    exe = _require_exe()
    _spawn_tracked([exe, "/crash", hex(crash_type)])
    return {"triggered": True, "type": crash_type}


def run_hang(hang_type: int) -> dict[str, Any]:
    if hang_type not in HANG_TYPES:
        raise MoslabError("bad_hang_type", f"hang type must be 0x01-0x03",
                          {"type": hang_type})
    exe = _require_exe()
    _spawn_tracked([exe, "/hang", hex(hang_type)])
    return {"triggered": True, "type": hang_type}
