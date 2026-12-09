"""Auto-discovered Windows PE export function library (feeds the WinAPI workbench's left-side block library).

Design boundaries:
- Catalog data comes from the export tables of DLLs/EXEs under the local
  System32 / SysWOW64; a background thread scans and caches it in process memory.
- Trust classification only affects UI hints; the real hard block is enforced
  again at the dynamic-call entry in core/winapi.py.
- blocked categories (write/delete/process/registry-write etc.) never reach
  the child-process call.
"""

from __future__ import annotations

import os
import re
import threading
import time
from pathlib import Path
from typing import Any

from moslab.core.errors import MoslabError

# Hard block: write/delete/rename, registry writes, process/thread control, memory writes, module loading, system shutdown, etc.
_BLOCKED = re.compile(
    r"(?i)(?:^|_)(?:create|write|delete|remove|rename|replace|truncate|erase|clear|set|"
    r"terminate|exit|kill|suspend|resume|inject|hook|shutdown|logoff|power|"
    r"loadlibrary|freelibrary|getprocaddress|virtualprotect|virtualalloc|virtualfree|"
    r"heapalloc|heapfree|globalalloc|globalfree|localalloc|localfree|"
    r"shellexecute|winexec|system|duplicatehandle|mapview|unmapview|flushview|"
    r"openprocess|openthread|createthread|createprocess|createfile|"
    r"reg(?:set|create|delete|rename|save|restore)|"
    r"nt(?:write|set|create|delete|terminate|openprocess|openfile|mapview|"
    r"allocate|free|protect|raiseuserfault)|"
    r"zw(?:write|set|create|delete|terminate))",
)

# Semi-enabled: non-read-only naming (safety cannot be confirmed from the name); the UI dims these to warn the user to be careful.
_GENERIC_OK = re.compile(r"(?i)^(?:get|query|is|enumerate|find|lookup|rtlget|rtlntdll|format|compare|wc|lstr)")

_STATE: dict[str, Any] = {
    "status": "idle",       # idle | scanning | ready
    "done": 0,
    "total": 0,
    "modules": {},          # name(lower) -> {name,path,exports,count}
    "module_list": [],      # lightweight module list (appended incrementally during the scan)
    "by_name": {},          # name(lower) -> [(module, export), ...]
    "total_exports": 0,     # running total (maintained incrementally to avoid summing everything per response)
    "built_at": 0.0,
    "error": None,
}
_LOCK = threading.Lock()
_WORKER: threading.Thread | None = None


def classify(name: str) -> str:
    """Returns generic (read-only-style naming) / restricted (uncertain) / blocked (hard block)."""
    if not name:
        return "restricted"
    if _BLOCKED.search(name):
        return "blocked"
    return "generic" if _GENERIC_OK.match(name) else "restricted"


def is_blocked(name: str) -> bool:
    return classify(name) == "blocked"


def scan_roots() -> list[Path]:
    # Only scan System32 matching the server process bitness: SysWOW64 holds 32-bit DLLs, which a 64-bit process cannot load.
    root = Path(os.environ.get("SystemRoot", r"C:\Windows"))
    return [root / "System32"]


def _scan() -> None:
    import pefile

    roots = [p for p in scan_roots() if p.is_dir()]
    files: list[Path] = []
    for root in roots:
        files.extend(root.glob("*.dll"))
        files.extend(root.glob("*.exe"))
    files = sorted({str(p).lower(): Path(p) for p in files}.values())
    with _LOCK:
        _STATE.update(status="scanning", done=0, total=len(files), error=None,
                      modules={}, module_list=[], by_name={}, total_exports=0)

    # Incremental commit: each parsed DLL enters _STATE immediately; the frontend displays it as it arrives
    for i, path in enumerate(files):
        try:
            pe = pefile.PE(str(path), fast_load=True)
            try:
                # DATA_DIRECTORY is already readable under fast_load: skip files with no export directory outright, avoiding expensive parsing
                dd = pe.OPTIONAL_HEADER.DATA_DIRECTORY
                exp_idx = pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXPORT"]
                if dd and len(dd) > exp_idx and dd[exp_idx].VirtualAddress:
                    pe.parse_data_directories(
                        directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_EXPORT"]])
                    exp = getattr(pe, "DIRECTORY_ENTRY_EXPORT", None)
                    items: list[dict] = []
                    if exp is not None:
                        for sym in exp.symbols:
                            if not sym.name:
                                continue  # pure ordinal exports have no callable name
                            name = sym.name.decode("utf-8", "replace")
                            items.append({
                                "name": name,
                                "ordinal": sym.ordinal,
                                "rva": sym.address,
                                "trust": classify(name),
                            })
                    if items:
                        stem = path.stem.lower()
                        module = {
                            "name": stem, "path": str(path),
                            "exports": sorted(items, key=lambda x: x["name"].lower()),
                            "count": len(items),
                            "dll_name": exp.name.decode("utf-8", "replace") if exp and exp.name else None,
                        }
                        with _LOCK:
                            _STATE["modules"][stem] = module
                            _STATE["module_list"].append(
                                {"name": stem, "path": str(path), "count": len(items),
                                 "dll_name": module["dll_name"]})
                            _STATE["total_exports"] += len(items)
                            for item in items:
                                _STATE["by_name"].setdefault(
                                    item["name"].lower(), []).append((stem, item))
            finally:
                pe.close()
        except Exception:
            pass  # a single unreadable PE does not affect the whole library
        with _LOCK:
            _STATE["done"] = i + 1
    with _LOCK:
        _STATE["module_list"].sort(key=lambda x: x["name"])
        _STATE["status"] = "ready"
        _STATE["built_at"] = time.time()
        _STATE["done"] = len(files)
        modules_snapshot = dict(_STATE["modules"])
        built_at = _STATE["built_at"]
    try:
        from moslab.core import userdb
        userdb.save_library(modules_snapshot, built_at)   # cache the whole library so restarts skip the scan
    except Exception:
        pass  # cache failure does not affect library availability


def start_scan(force: bool = False) -> dict:
    """When idle, prefer loading the cache from the user database; only start a background scan if there is no cache or force is set.

    Note: _LOCK is not reentrant — inside the lock always call
    _status_locked(), never status().
    """
    global _WORKER
    with _LOCK:
        if _STATE["status"] == "scanning":
            return _status_locked()
        if _STATE["status"] == "ready" and not force:
            return _status_locked()
        if _STATE["status"] == "idle" and not force and _load_cached_library():
            return _status_locked()
        _STATE.update(status="scanning", done=0, total=0, error=None)
        _WORKER = threading.Thread(target=_scan, name="moslab-pe-library-scan", daemon=True)
        _WORKER.start()
    return _status_locked()


def _load_cached_library() -> bool:
    """Load the export library cache from user.db into _STATE; returns True on success."""
    try:
        from moslab.core import userdb
        modules = userdb.load_library()
    except Exception:
        return False
    if not modules:
        return False
    by_name: dict[str, list] = {}
    module_list = []
    total = 0
    for name, m in modules.items():
        module_list.append({"name": name, "path": m["path"], "count": m["count"],
                            "dll_name": m.get("dll_name")})
        total += m["count"]
        for item in m["exports"]:
            by_name.setdefault(item["name"].lower(), []).append((name, item))
    module_list.sort(key=lambda x: x["name"])
    built = 0.0
    try:
        from moslab.core import userdb
        built = userdb.library_built_at() or 0.0
    except Exception:
        pass
    _STATE.update(modules=modules, module_list=module_list, by_name=by_name,
                  total_exports=total, status="ready", built_at=built,
                  done=len(module_list), total=len(module_list))
    return True


def status(since: int = 0) -> dict:
    """Library status. `since` is the number of modules the client has already received; returns the incremental list after it (paged pull)."""
    with _LOCK:
        return _status_locked(since)


def _status_locked(since: int = 0) -> dict:
    """Lock-holding version of status() (the caller must already hold _LOCK)."""
    ml = _STATE["module_list"]
    return {
        "status": _STATE["status"],
        "progress": {"done": _STATE["done"], "total": _STATE["total"]},
        "total_modules": len(ml),
        "modules": ml[max(0, since):],
        "total_exports": _STATE["total_exports"],
        "built_at": _STATE["built_at"],
        "error": _STATE["error"],
    }


def module_exports(name: str, offset: int = 0, limit: int = 0) -> dict:
    """Module exports pagination: limit entries from offset (0 = all)."""
    with _LOCK:
        m = _STATE["modules"].get((name or "").lower())
        if m is None:
            raise MoslabError("unknown_module", f"module {name!r} not found in PE library")
        exps = m["exports"]
        off = max(0, int(offset))
        chunk = exps[off:off + int(limit)] if int(limit) > 0 else exps[off:]
        return {
            "name": m["name"], "path": m["path"], "exports": chunk,
            "total": len(exps), "offset": off,
        }


def find_export(name: str, module: str | None = None) -> dict | None:
    """Dynamic-call resolution: exact (module, name) match first, otherwise the first match by name."""
    with _LOCK:
        if module:
            m = _STATE["modules"].get(module.lower())
            if m:
                for item in m["exports"]:
                    if item["name"].lower() == name.lower():
                        return {"module": m["name"], "path": m["path"], **item}
            return None
        hits = _STATE["by_name"].get(name.lower())
        if not hits:
            return None
        mod, item = hits[0]
        return {"module": mod, "path": _STATE["modules"][mod]["path"], **item}


def resolve_path(module: str) -> str:
    """Absolute DLL path for the worker to load; if not scanned, falls back to the module name for the system to resolve."""
    with _LOCK:
        m = _STATE["modules"].get((module or "").lower())
        return m["path"] if m else module
