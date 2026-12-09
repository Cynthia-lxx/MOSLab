"""WinAPI playground endpoints. The whitelist lives in core/winapi.py; this
layer only validates JSON shapes and forwards."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query, Request

from moslab.core import winapi, winapi_library, userdb
from moslab.core.errors import MoslabError

router = APIRouter()


@router.get("/catalog")
def catalog() -> dict:
    """Whitelisted callable APIs with parameter schemas (for UI call cards)."""
    return winapi.catalog()


@router.get("/library")
def library(request: Request) -> dict:
    """PE export library status; `since` is the number of modules the client
    has already received, and the response contains the incremental list after it.

    The first request automatically starts a background scan; results stream
    back as they arrive while the scan is in progress (frontend polls and
    pulls incrementally).
    """
    try:
        since = max(0, int(request.query_params.get("since", "0")))
    except ValueError:
        since = 0
    st = winapi_library.status(since=since)
    if st["status"] == "idle":
        return winapi_library.start_scan()
    return st


@router.post("/library/scan")
def library_scan(body: dict | None = None) -> dict:
    """Manually trigger (optionally force) a rescan of system DLL/EXE export tables."""
    return winapi_library.start_scan(force=bool((body or {}).get("force")))


@router.get("/library/module")
def library_module(
    request: Request,
    name: Annotated[str, Query(min_length=1)],
) -> dict:
    """Export function list for a single DLL (paginated: offset/limit, limit=0 means all)."""
    qp = request.query_params
    try:
        offset = max(0, int(qp.get("offset", "0")))
        limit = max(0, int(qp.get("limit", "0")))
    except ValueError:
        offset, limit = 0, 0
    return winapi_library.module_exports(name, offset=offset, limit=limit)


@router.post("/run")
def run(body: dict) -> dict:
    """Execute a program: body {"program": [call/repeat/if/break/continue blocks]}.

    Legacy flat queues {"calls": [{"api", "args"}, ...]} still accepted.
    """
    prog = body.get("program")
    if prog is not None:
        if not isinstance(prog, list):
            raise MoslabError("bad_queue", '"program" must be a list of blocks')
        return winapi.run_program(prog)
    calls = body.get("calls")
    if calls is None and body.get("api"):
        calls = [{"api": body["api"], "args": body.get("args") or {}}]
    if not isinstance(calls, list):
        raise MoslabError("bad_queue", 'body must contain "program" or "calls"')
    return winapi.run_queue(calls)


@router.get("/programs")
def programs() -> dict:
    """Orchestration programs saved in the user database (newest update first)."""
    return {"programs": userdb.list_programs()}


@router.post("/programs")
def programs_save(body: dict) -> dict:
    """Save/update an orchestration: {name, program, asm_text?}, upsert by name."""
    name = (body.get("name") or "").strip()
    if not name:
        raise MoslabError("bad_program", '"name" is required')
    if len(name) > 80:
        raise MoslabError("bad_program", "name is limited to 80 chars")
    prog = body.get("program")
    if not isinstance(prog, list):
        raise MoslabError("bad_program", '"program" must be a list of blocks')
    return userdb.save_program(name, prog, str(body.get("asm_text") or ""))


@router.get("/programs/{pid}")
def programs_get(pid: int) -> dict:
    return userdb.get_program(pid)


@router.delete("/programs/{pid}")
def programs_delete(pid: int) -> dict:
    userdb.delete_program(pid)
    return {"ok": True}


@router.get("/sessions")
def sessions() -> dict:
    """Recent queue executions (most recent first, in-memory only)."""
    return {"sessions": winapi.sessions()}


@router.post("/asm")
def asm(body: dict) -> dict:
    """Assemble x86-64 text to bytes (keystone) + capstone round-trip. Never executed."""
    text = body.get("text") or ""
    return winapi.assemble(str(text))
