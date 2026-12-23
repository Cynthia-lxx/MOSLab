# -*- coding: utf-8 -*-
"""REST layer for the read-only Address Space inspector (thin forwarding, same pattern as api/shell.py: errors are raised directly)."""
from fastapi import APIRouter, Query
from fastapi.responses import FileResponse

from moslab.core.addrspace import (hex_preview, list_processes, locate,
                                   module_info, region_analysis, regions,
                                   strings_scan, summary)
from moslab.core.disasm import MAX_DISASM, arches as disasm_arches
from moslab.core.disasm import disasm_preview
from moslab.core.errors import MoslabError

router = APIRouter()


def _parse_hex(value: str, what: str) -> int:
    try:
        return int(value, 16)
    except (ValueError, TypeError) as exc:
        raise MoslabError("as_bad_addr", f"{what} is not valid (hex required)") from exc


@router.get("/processes")
def get_processes():
    return list_processes()


@router.get("/summary")
def get_summary(pid: int = Query(...)):
    return summary(pid)


@router.get("/regions")
def get_regions(pid: int = Query(...), limit: int = 400, offset: int = 0,
                commit_only: bool = True):
    return regions(pid, limit=min(max(limit, 1), 2000), offset=max(offset, 0),
                   commit_only=commit_only)


@router.get("/hex")
def get_hex(pid: int = Query(...), addr: str = Query(...), length: int = 128):
    return hex_preview(pid, _parse_hex(addr, "address"), length)


@router.get("/locate")
def get_locate(pid: int = Query(...), addr: str = Query(...)):
    return locate(pid, _parse_hex(addr, "address"))


@router.get("/module")
def get_module(pid: int = Query(...), base: str = Query(...)):
    return module_info(pid, _parse_hex(base, "base"))


@router.get("/module-file")
def get_module_file(pid: int = Query(...), base: str = Query(...)):
    # Whitelist: only module files already loaded by the target process
    info = module_info(pid, _parse_hex(base, "base"))
    return FileResponse(info["path"], filename=info["name"])


@router.get("/analyze")
def get_analyze(pid: int = Query(...), addr: str = Query(...), max_bytes: int = 1024 * 1024):
    # bounded sample + explicit trigger (frontend button); heavy read loops live here
    return region_analysis(pid, _parse_hex(addr, "address"), max_bytes)


@router.get("/disasm/arches")
def get_disasm_arches():
    return disasm_arches()


@router.get("/disasm")
def get_disasm(pid: int = Query(...), addr: str = Query(...),
               max_bytes: int = 64 * 1024, load: str | None = None,
               arch: str = "x86", mode: str = "64", syntax: str = ""):
    # bounded read + explicit trigger (frontend button); heavy decoding lives here
    load_addr = _parse_hex(load, "load address") if load else None
    return disasm_preview(pid, _parse_hex(addr, "address"), min(int(max_bytes), MAX_DISASM),
                          load_addr, arch, mode, syntax)


@router.get("/strings")
def get_strings(pid: int = Query(...), addr: str = Query(...), max_bytes: int = 256 * 1024,
                min_length: int = 5, ascii: bool = True, utf8: bool = True,
                utf16le: bool = True, utf16be: bool = False):
    return strings_scan(pid, _parse_hex(addr, "address"), max_bytes, min_length,
                        ascii, utf8, utf16le, utf16be)
