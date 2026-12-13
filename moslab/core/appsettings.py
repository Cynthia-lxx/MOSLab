"""Application-level settings (persistent config shared by client and server).

Stored at data/settings.json (git-ignored).
Fields:
  port            server port (default 8766; CLI --port takes precedence over
                  this value. Deliberately not 8765 — the NTLab/OI default
                  port — to avoid fighting over it on the same machine)
  color_terminal  colored terminal output (uvicorn log and banner colors)
  no_console      program terminal switch: true=no black box by default
                  (EXE window build / pythonw.exe), false=with terminal
                  (python.exe; the frozen build calls AllocConsole on the fly)
  open_browser    whether to open a browser automatically when starting in
                  server mode (ignored in GUI mode)
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from threading import Lock

# Packaging (PyInstaller EXE / fspack dist): data files sit next to the exe (portable); dev mode uses the project root
from moslab.core.apppaths import base_dir as _base_dir

_BASE = _base_dir()
_PATH = _BASE / "data" / "settings.json"

_DEFAULTS: dict = {
    "port": 8766,
    "color_terminal": True,
    "no_console": True,
    "open_browser": True,
}

_TYPES = {
    "port": int,
    "color_terminal": bool,
    "no_console": bool,
    "open_browser": bool,
}

_LOCK = Lock()


class SettingsError(ValueError):
    """Field validation failed."""


def _validate(data: dict) -> dict:
    out = {}
    for key, typ in _TYPES.items():
        v = data.get(key, _DEFAULTS[key])
        if typ is int:
            if isinstance(v, bool) or not isinstance(v, int):
                raise SettingsError(f"port must be an integer, got {v!r}")
            if not (1 <= v <= 65535):
                raise SettingsError(f"port out of range 1-65535 ({v})")
            out[key] = int(v)
        else:
            out[key] = bool(v)
    return out


def load() -> dict:
    """Read settings; fall back to defaults if the file is missing/corrupt (the bad file is renamed to .bak to preserve the scene)."""
    with _LOCK:
        return _load_unlocked()


def _load_unlocked() -> dict:
    if not _PATH.is_file():
        return dict(_DEFAULTS)
    try:
        raw = json.loads(_PATH.read_text("utf-8-sig"))   # utf-8-sig tolerates a BOM
        return _validate(raw if isinstance(raw, dict) else {})
    except (json.JSONDecodeError, SettingsError, OSError):
        try:
            _PATH.replace(_PATH.with_suffix(".json.bak"))
        except OSError:
            pass
        return dict(_DEFAULTS)


def save(data: dict) -> dict:
    """Validate and write atomically (keys not provided keep their current value); returns the full settings after saving."""
    with _LOCK:
        merged = {**_load_unlocked(), **dict(data)}
        clean = _validate(merged)
        _PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp_fd, tmp_name = tempfile.mkstemp(dir=str(_PATH.parent), suffix=".tmp")
        try:
            with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
                json.dump(clean, f, ensure_ascii=False, indent=2)
            os.replace(tmp_name, _PATH)   # os.replace is an atomic overwrite on Windows
        except BaseException:
            try:
                os.remove(tmp_name)
            except OSError:
                pass
            raise
        return dict(clean)


def current_port(cli_port: int | None = None) -> int:
    """Effective port: CLI argument > settings file > default."""
    if cli_port is not None:
        return int(cli_port)
    return int(load()["port"])
