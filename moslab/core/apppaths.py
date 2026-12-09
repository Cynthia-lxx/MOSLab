"""Unified root-directory and frozen-mode detection across packaging methods.

Three run modes are supported:
  dev mode      project root (two levels above moslab/core/..)
  PyInstaller   sys.frozen=True, next to the exe
  fspack        sys.frozen not set; the dist root has the _entry_moslab.py
                marker file, and sys.executable is dist\\moslab.exe (C
                loader) or dist\\runtime\\python.exe (direct debug entry script)
"""

from __future__ import annotations

import sys
from pathlib import Path

_ENTRY_MARKER = "_entry_moslab.py"   # fspack-generated entry wrapper, unique in the dist root


def fspack_dist_root() -> Path | None:
    """fspack artifact root (the directory containing _entry_moslab.py); returns None when not running under fspack.

    sys.executable has two shapes, each probed one level upward: the loader
    exe itself sits in the dist root; the runtime interpreter sits one level
    below it in the runtime/ directory.
    """
    exe_dir = Path(sys.executable).resolve().parent
    for base in (exe_dir, exe_dir.parent):
        if (base / _ENTRY_MARKER).is_file():
            return base
    return None


def is_frozen() -> bool:
    """Whether running from a packaged artifact (PyInstaller or fspack)."""
    return bool(getattr(sys, "frozen", False)) or fspack_dist_root() is not None


def base_dir() -> Path:
    """Root directory holding data files (data/): next to the exe/dist (packaged) or the project root (dev)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    dist = fspack_dist_root()
    if dist is not None:
        return dist
    return Path(__file__).resolve().parents[2]
