"""MOSLab — local B/S lab toolkit (browser and/or embedded GUI client)."""

import os
import sys

__version__ = "0.1.0"


def _ensure_pywin32_paths() -> None:
    """Make pywin32 importable in packaged (fspack/PyInstaller) builds.

    pywin32's .pth file adds ``win32`` / ``win32\\lib`` to sys.path and ships its
    DLLs in ``pywin32_system32``. Embeddable runtimes never process .pth files
    (site.py only scans the prefix's own site-packages), so without this the
    first ``import win32evtlog`` raises ModuleNotFoundError and the API package
    dies at import time. Dev (venv) mode already gets these entries from the
    .pth file, so the inserts are no-ops there.
    """
    for base in list(sys.path):
        if not base or not os.path.isabs(base):
            continue
        if not os.path.isfile(os.path.join(base, "win32", "win32api.pyd")):
            continue
        for sub in ("win32", os.path.join("win32", "lib"), "pywin32_system32"):
            p = os.path.join(base, sub)
            if os.path.isdir(p) and p not in sys.path:
                sys.path.insert(0, p)
        dll_dir = os.path.join(base, "pywin32_system32")
        if os.path.isdir(dll_dir):
            try:
                os.add_dll_directory(dll_dir)
            except OSError:
                pass
        return


_ensure_pywin32_paths()
