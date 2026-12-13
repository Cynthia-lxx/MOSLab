# -*- coding: utf-8 -*-
"""REST layer for the sync objects section (thin forwarding, same pattern as api/procs.py)."""
from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import sync as sync_core

router = APIRouter()


class LabOpBody(BaseModel):
    key: str
    op: str


@router.get("/lab")
def get_lab():
    """Fast layer: lab bench object state (milliseconds, may auto-load)."""
    return sync_core.lab_state()


@router.post("/lab/op")
def post_lab_op(body: LabOpBody):
    """Lab bench manipulation: runs op and returns the latest state."""
    return sync_core.lab_op(body.key, body.op)


@router.get("/scan")
def get_scan(force: bool = Query(False, description="Force a rescan (bypasses the TTL cache)")):
    """Deep scan (manual trigger): system-wide sync object aggregation. TTL guards against rapid clicks."""
    return sync_core.scan(force=force)


@router.get("/proc-handles")
def get_proc_handles(pid: int = Query(...)):
    """Deep layer: sync handle details for a process (reads the scan cache)."""
    return sync_core.proc_handles(pid)


@router.get("/handle")
def get_handle(
    pid: int = Query(...),
    handle: str = Query(..., description="Handle value, hex (e.g. 0x8) or decimal"),
):
    """Deep layer: single-handle inspection (duplicate + object name/state, called on click)."""
    value = int(handle, 16) if handle.lower().startswith("0x") else int(handle, 10)
    return sync_core.handle_info(pid, value)
