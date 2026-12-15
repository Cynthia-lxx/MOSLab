"""Shell sessions and shell detection (pywinpty pseudo-terminal wrapper).

Two-tier detection, layered by compute cost:
  fast tier detect_shells(): only existence checks at known install
  locations (milliseconds), called automatically with /shells;
  deep tier scan_shells(): walks PATH directories + common package-manager
  directories looking for various shells (seconds), triggered manually only
  via POST /api/shell/scan, results persisted to data/shell_scan.json.
Custom shells are stored in data/shell_custom.json and merged with detected
results into the registry.

Background: an earlier attempt hand-rolled ConPTY in ctypes following the
Microsoft Terminal repo's MiniTerm sample (Refs/terminal-main, MIT) — on
this machine "child-process output bypassed the PTY and wrote straight into
the parent's stdio", so we switched to pywinpty (the same backend as
VS Code/Jupyter), which behaves fully.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

from winpty import PtyProcess

from moslab.core.apppaths import base_dir
from moslab.core.errors import MoslabError

# ---------------------------------------------------------------- candidate registry

_ENV_PF = os.environ.get("ProgramFiles", r"C:\Program Files")
_ENV_PF86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
_ENV_ROOT = os.environ.get("SystemRoot", r"C:\Windows")
_ENV_HOME = os.environ.get("USERPROFILE", "")

# id → candidate: paths lists common install locations by priority; args startup arguments; probe an optional extra availability check
_KNOWN_CANDIDATES: dict[str, dict] = {
    "powershell": {"name": "PowerShell",
                   "paths": [rf"{_ENV_ROOT}\System32\WindowsPowerShell\v1.0\powershell.exe"],
                   "args": ["-NoLogo"]},
    "cmd": {"name": "cmd", "paths": [rf"{_ENV_ROOT}\System32\cmd.exe"], "args": []},
    "pwsh": {"name": "PowerShell 7",
             "paths": [rf"{_ENV_PF}\PowerShell\7\pwsh.exe",
                       rf"{_ENV_PF}\PowerShell\7-preview\pwsh.exe",
                       rf"{_ENV_HOME}\scoop\apps\pwsh\current\pwsh.exe"],
             "args": ["-NoLogo"]},
    "gitbash": {"name": "Git Bash",
                "paths": [rf"{_ENV_PF}\Git\bin\bash.exe",
                          rf"{_ENV_PF86}\Git\bin\bash.exe",
                          rf"{_ENV_HOME}\scoop\apps\git\current\bin\bash.exe"],
                "args": ["-i", "-l"]},
    "cygwin": {"name": "Cygwin",
               "paths": [r"C:\cygwin64\bin\bash.exe", r"C:\cygwin\bin\bash.exe"],
               "args": ["-i", "-l"]},
    "msys2": {"name": "MSYS2", "paths": [r"C:\msys64\usr\bin\bash.exe"], "args": ["-i", "-l"]},
    "nu": {"name": "Nushell",
           "paths": [rf"{_ENV_PF}\nu\bin\nu.exe",
                     rf"{_ENV_HOME}\scoop\apps\nu\current\nu.exe"],
           "args": []},
    "busybox": {"name": "BusyBox (ash)",
                "paths": [rf"{_ENV_PF}\Git\usr\bin\busybox.exe", rf"{_ENV_PF}\BusyBox\busybox.exe"],
                "args": ["ash"]},
}

# exe names the deep scan looks for in PATH directories → registry entries (ids without a match use the exe name as the id)
_SCAN_EXES: dict[str, dict] = {
    "nu.exe": {"name": "Nushell", "args": []},
    "fish.exe": {"name": "fish", "args": []},
    "elvish.exe": {"name": "Elvish", "args": []},
    "xonsh.exe": {"name": "xonsh", "args": []},
    "busybox.exe": {"name": "BusyBox", "args": ["ash"]},
    "bash.exe": {"name": "bash", "args": ["-i", "-l"]},
    "pwsh.exe": {"name": "PowerShell 7", "args": ["-NoLogo"]},
}

_SCAN_CACHE = base_dir() / "data" / "shell_scan.json"
_CUSTOM_FILE = base_dir() / "data" / "shell_custom.json"

_registry_lock = threading.Lock()
_registry: dict[str, dict] = {}   # id → {name, path, args, source}


def _load_custom() -> dict[str, dict]:
    if not _CUSTOM_FILE.is_file():
        return {}
    try:
        data = json.loads(_CUSTOM_FILE.read_text("utf-8-sig"))
        return {d["id"]: d for d in data if isinstance(d, dict) and d.get("id") and d.get("path")}
    except Exception:
        return {}


def _load_scan_cache() -> dict[str, dict]:
    if not _SCAN_CACHE.is_file():
        return {}
    try:
        data = json.loads(_SCAN_CACHE.read_text("utf-8-sig"))
        return {d["id"]: d for d in data.get("items", []) if isinstance(d, dict) and d.get("path")}
    except Exception:
        return {}


def _rebuild_registry() -> None:
    """Merge registry = known-location quick check + scan cache + user customizations."""
    with _registry_lock:
        _registry.clear()
        for sid, cand in _KNOWN_CANDIDATES.items():
            for path in cand["paths"]:
                if Path(path).is_file():
                    _registry[sid] = {"name": cand["name"], "path": path,
                                      "args": cand["args"], "source": "known"}
                    break
        wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
        # WSL relies on the cache only: the fast tier never synchronously
        # launches wsl.exe (on machines without a distro it may try to start
        # the WSL service and block for seconds). With no cache,
        # detect_shells triggers a background live probe whose result is
        # visible to the next call.
        cached = _wsl_cache
        if wsl_exe.is_file() and cached is not None \
                and time.monotonic() - cached[0] < 300 and cached[1]:
            _registry.setdefault("wsl", {"name": "WSL", "path": str(wsl_exe), "args": [],
                                         "source": "known"})
        for sid, item in {**_load_scan_cache(), **_load_custom()}.items():
            if sid not in _registry and Path(item["path"]).is_file():
                _registry[sid] = {**item, "source": item.get("source", "custom" if sid in _load_custom() else "scanned")}


# ---------------------------------------------------------------- fast-tier detection

def detect_shells() -> list[dict]:
    """Fast tier: known install locations + cached scan/custom results (milliseconds, called automatically with /shells)."""
    _rebuild_registry()
    _wsl_bg_refresh_if_stale()   # non-blocking: background thread probes WSL live; the result is visible to the next call
    with _registry_lock:
        items = [{"id": sid, **meta} for sid, meta in sorted(_registry.items())]
    return items


def shell_argv(sid: str) -> list[str] | None:
    """Startup argument list for a shell id; returns None for unknown ids."""
    _rebuild_registry()
    with _registry_lock:
        meta = _registry.get(sid)
    return [meta["path"], *meta["args"]] if meta else None


# ---------------------------------------------------------------- deep scan

_wsl_cache: tuple[float, bool] | None = None   # (monotonic_ts, usable)
_wsl_bg_lock = threading.Lock()
_wsl_bg_running = False


def _wsl_bg_refresh_if_stale() -> None:
    """Background thread probes WSL live when the cache is missing/stale — fast-tier callers never wait on wsl.exe."""
    global _wsl_bg_running
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if not wsl_exe.is_file():
        return
    if _wsl_cache is not None and time.monotonic() - _wsl_cache[0] < 300:
        return
    with _wsl_bg_lock:
        if _wsl_bg_running:
            return
        _wsl_bg_running = True

    def _run() -> None:
        global _wsl_bg_running
        try:
            _wsl_usable(force=True)
            _rebuild_registry()   # cache refreshed; the wsl entry is visible to subsequent calls
        finally:
            _wsl_bg_running = False

    threading.Thread(target=_run, daemon=True, name="wsl-probe").start()


def _wsl_usable(force: bool = False) -> bool:
    """wsl.exe exists and a distro is installed (result cached 5 minutes; fast tier uses the cache; deep scan passes force=True for a live check).

    wsl.exe output is UTF-16LE. On machines without a distro wsl.exe may try
    to start the WSL service and block for seconds — the fast tier must
    never launch it synchronously on every call.
    """
    global _wsl_cache
    import subprocess

    now = time.monotonic()
    if not force and _wsl_cache is not None and now - _wsl_cache[0] < 300:
        return _wsl_cache[1]

    ok = False
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if wsl_exe.is_file():
        try:
            out = subprocess.run([str(wsl_exe), "--list", "--quiet"],
                                 capture_output=True, timeout=5).stdout
            text = out.decode("utf-16-le", errors="replace") if out.startswith(b"\xff\xfe") \
                else out.decode("utf-8", errors="replace")
            names = [x.strip() for x in text.replace("\x00", "").splitlines() if x.strip()]
            ok = bool(names) and not any("未安装" in n or "not installed" in n.lower() for n in names)
        except Exception:
            ok = False
    _wsl_cache = (now, ok)
    return ok


def scan_shells() -> dict:
    """Deep scan: walks PATH directories looking for various shells (seconds, manual trigger only).

    Results are merged and deduplicated with known locations, then persisted
    to data/shell_scan.json.
    """
    import subprocess

    found: dict[str, dict] = {}
    seen_dirs: set[str] = set()
    for raw in os.environ.get("PATH", "").split(os.pathsep):
        d = raw.strip('" ')
        if not d or d.lower() in seen_dirs:
            continue
        seen_dirs.add(d.lower())
        try:
            with os.scandir(d) as it:
                names = {e.name.lower(): e.path for e in it if e.is_file()}
        except OSError:
            continue
        for exe, cand in _SCAN_EXES.items():
            p = names.get(exe)
            if not p:
                continue
            sid = Path(exe).stem
            if sid == "bash" and ("git" in p.lower() or "msys" in p.lower() or "cygwin" in p.lower()):
                continue   # Git Bash / MSYS2 / Cygwin are handled via known candidates
            if sid == "pwsh":
                sid = "pwsh"
            if sid in _KNOWN_CANDIDATES:
                continue   # known candidates are handled by the fast tier
            if sid not in found:
                found[sid] = {"id": sid, "name": cand["name"], "path": p,
                              "args": cand["args"], "source": "scanned"}

    # WSL deep scan: actually launch wsl.exe --list to confirm a distro
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if wsl_exe.is_file() and "wsl" not in found:
        try:
            if _wsl_usable(force=True):   # one live check is enough (force includes the real launch)
                found["wsl"] = {"id": "wsl", "name": "WSL", "path": str(wsl_exe),
                                "args": [], "source": "scanned"}
        except Exception:
            pass

    # merge the cache (new discoveries this run take priority, old entries kept)
    cached = _load_scan_cache()
    merged = {**cached, **found}
    _SCAN_CACHE.parent.mkdir(parents=True, exist_ok=True)
    _SCAN_CACHE.write_text(json.dumps(
        {"ts": time.time(), "items": list(merged.values())}, ensure_ascii=False, indent=2), "utf-8")

    _rebuild_registry()
    with _registry_lock:
        items = [{"id": sid, **meta} for sid, meta in sorted(_registry.items())]
    return {"scanned_new": len(found), "total": len(items), "items": items}


# ---------------------------------------------------------------- shell integration (OSC 133 / 9;9)

# PowerShell prompt override emitting the Windows-Terminal shell-integration
# sequence set: 133;D;<exit> (previous command end) -> 133;A (prompt start)
# -> 9;9;<cwd> -> 133;B (command start). Passed via -EncodedCommand so no
# quoting survives the command line; -NoExit keeps the session interactive.
# PS double-quoted strings treat backslash as literal, so each OSC terminator
# (ESC \) sits right before the closing quote — the fragments are concatenated.
_INT_PWSH_SCRIPT = (
    "$esc = [char]27\n"
    "function global:prompt {\n"
    "  $le = if ($Global:LASTEXITCODE -ne $null) { $Global:LASTEXITCODE } else { 0 }\n"
    "  $cwd = $ExecutionContext.SessionState.Path.CurrentLocation\n"
    "  \"$esc]133;D;$le$esc\\\" + \"$esc]133;A$esc\\\" + \"$esc]9;9;${cwd}$esc\\\" + "
    "\"$esc]133;B$esc\\\" + \"${cwd}> \"\n"
    "}\n"
)

# cmd has no exit-code reporting in its prompt meta chars — the documented
# single-line PROMPT template (WT shell-integration spec), $P$G keeps the
# standard look.
_INT_CMD_PROMPT = "PROMPT $e]133;D$e\\$e]133;A$e\\$e]9;9;$P$e\\$e]133;B$e\\$P$G"


def shell_integrated_argv(sid: str, argv: list[str]) -> list[str]:
    """Startup argv with shell integration injected (opt-in per session via
    the WS ?si=1 flag). PowerShell family gets the OSC 133/9;9 prompt via an
    encoded command (immune to quoting), cmd gets the documented PROMPT
    template; shells without a workable injection return argv unchanged —
    the frontend's Enter fallback still yields command blocks."""
    if not argv:
        return argv
    name = Path(argv[0]).name.lower()
    if name in ("powershell.exe", "pwsh.exe", "pwsh-preview.exe"):
        import base64
        enc = base64.b64encode(_INT_PWSH_SCRIPT.encode("utf-16-le")).decode("ascii")
        return [argv[0], "-NoLogo", "-NoExit", "-EncodedCommand", enc]
    if name == "cmd.exe":
        return [argv[0], "/k", _INT_CMD_PROMPT]
    return argv


# ---------------------------------------------------------------- sessions

DEFAULT_SHELL_ARGV = ["powershell.exe", "-NoLogo"]

# Debug log: with MOSLAB_SHELL_DEBUG=1, records the session lifecycle step by step into data/shell_debug.log
# (finest-grained step tracing: spawn arguments / pid / each read-loop pass / write / resize / exit, all timestamped)
_DEBUG = os.environ.get("MOSLAB_SHELL_DEBUG", "") == "1"
_DEBUG_LOG = base_dir() / "data" / "shell_debug.log"


def _dbg(msg: str) -> None:
    if not _DEBUG:
        return
    try:
        _DEBUG_LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(_DEBUG_LOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} +{time.monotonic()%1000:07.3f} {msg}\n")
    except Exception:
        pass


class ShellSession:
    """One interactive shell session (pseudo-terminal via pywinpty).

    The read loop runs on a background thread. pywinpty is instantiated with
    PYWINPTY_BLOCK=0 (non-blocking mode): the native blocking read (default)
    can hang forever with no observability when the conpty backend's output
    pipe misbehaves; in non-blocking mode empty data returns '' and a real
    EOF raises EOFError — observable and recoverable.
    MOSLAB_SHELL_BACKEND=1 switches to the legacy winpty backend
    (0=conpty, default) for A/B testing.
    """

    def __init__(self, argv: list[str] = None, cols: int = 100, rows: int = 30,
                 on_output=None, cwd: str | None = None) -> None:
        self.argv = argv or DEFAULT_SHELL_ARGV
        self.on_output = on_output or (lambda data: None)
        self._lock = threading.Lock()
        self._closed = False
        self.exited = False
        self.exitstatus: int | None = None
        self._first_output: float | None = None
        self._t0 = time.monotonic()

        _dbg(f"spawn begin argv={self.argv} cwd={cwd!r} dims=({rows},{cols})")
        os.environ["PYWINPTY_BLOCK"] = "0"
        backend = int(os.environ.get("MOSLAB_SHELL_BACKEND", "0") or 0)
        try:
            self._pty = PtyProcess.spawn(self.argv, dimensions=(rows, cols), cwd=cwd,
                                         backend=backend)
        except Exception as exc:
            _dbg(f"spawn FAILED {exc!r}")
            raise MoslabError("shell_spawn_failed", f"Shell spawn failed ({exc})") from exc
        self.pid = self._pty.pid
        _dbg(f"spawn ok pid={self.pid} backend={backend} "
             f"setup={time.monotonic()-self._t0:.3f}s")

        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        idle_spins = 0
        while True:
            try:
                data = self._pty.read(4096)
            except EOFError:
                _dbg(f"pid={self.pid} read EOF after {time.monotonic()-self._t0:.3f}s")
                break
            except Exception as exc:
                _dbg(f"pid={self.pid} read error {exc!r} after {time.monotonic()-self._t0:.3f}s")
                break
            if "0011Ignore" in data:
                # strip pywinpty's internal thread's empty-read marker when it gets merged with real data in non-blocking mode
                data = data.replace("0011Ignore", "")
            if not data:
                idle_spins += 1
                if idle_spins % 250 == 0:   # heartbeat every ~5s to avoid spamming the log
                    _dbg(f"pid={self.pid} idle {time.monotonic()-self._t0:.1f}s "
                         f"alive={self._pty.isalive()}")
                time.sleep(0.02)
                continue
            idle_spins = 0
            if self._first_output is None:
                self._first_output = time.monotonic()
                _dbg(f"pid={self.pid} FIRST OUTPUT at "
                     f"{self._first_output-self._t0:.3f}s ({len(data)} bytes)")
            try:
                self.on_output(data)
            except Exception as exc:
                _dbg(f"pid={self.pid} on_output error {exc!r}")
        self.exited = True
        try:
            self.exitstatus = self._pty.exitstatus
        except Exception:
            self.exitstatus = None
        _dbg(f"pid={self.pid} reader exited status={self.exitstatus} "
             f"total={time.monotonic()-self._t0:.3f}s")
        if not self._closed:
            self.close()

    def write(self, data: str) -> None:
        if self._closed or self.exited:
            return
        with self._lock:
            try:
                _dbg(f"pid={self.pid} write {len(data)} bytes")
                self._pty.write(data)
            except Exception as exc:
                _dbg(f"pid={self.pid} write FAILED {exc!r}")
                raise MoslabError("shell_write_failed", f"Write failed ({exc})") from exc

    def resize(self, cols: int, rows: int) -> None:
        if self._closed or self.exited:
            return
        cols = max(2, min(int(cols), 500))
        rows = max(2, min(int(rows), 200))
        with self._lock:
            try:
                _dbg(f"pid={self.pid} resize {cols}x{rows}")
                self._pty.setwinsize(rows, cols)
            except Exception as exc:
                _dbg(f"pid={self.pid} resize FAILED {exc!r}")
                raise MoslabError("shell_resize_failed", f"Resize failed ({exc})") from exc

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        _dbg(f"pid={self.pid} close alive={self._pty.isalive()}")
        try:
            if self._pty.isalive():
                self._pty.terminate(force=True)
        except Exception:
            pass
