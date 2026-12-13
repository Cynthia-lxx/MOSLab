# -*- coding: utf-8 -*-
"""REST layer for the scheduling section (thin forwarding, same pattern as api/sync.py)."""
from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import sched as sched_core

router = APIRouter()


class SelfOpBody(BaseModel):
    target: str          # proc | thread
    op: str              # class | boost | affinity | priority
    value: int | str | bool
    key: int | None = None   # tid when target=thread


class ProcOpBody(SelfOpBody):
    pid: int | None = None   # None = this service process


@router.get("/topo")
def get_topo():
    """Fast layer: core topology + per-core utilization (milliseconds, may auto-call)."""
    return sched_core.topology()


@router.get("/proc")
def get_proc(pid: int | None = Query(None, description="Target process PID, defaults to this server process")):
    """Fast layer: process scheduling state (class/boost/affinity/thread relative priority)."""
    return sched_core.proc_state(pid)


@router.post("/proc/op")
def post_proc_op(body: ProcOpBody):
    """Lab bench operation (writes the target process, default this service process); returns the latest state."""
    return sched_core.proc_op(body.pid, body.target, body.op, body.value, body.key)


@router.get("/self")
def get_self():
    """Compatibility alias: scheduling state of this service process."""
    return sched_core.proc_state(None)


@router.post("/self/op")
def post_self_op(body: SelfOpBody):
    """Compatibility alias: lab bench operation (writes this own process)."""
    return sched_core.proc_op(None, body.target, body.op, body.value, body.key)


@router.get("/snapshot")
def get_snapshot(
    window: float = Query(1.0, ge=0.3, le=3.0, description="Differential window in seconds"),
    force: bool = Query(False, description="Force a rescan (bypasses the TTL cache)"),
):
    """Deep scan (manual trigger): system-wide thread CPU-time differential ranking within the window."""
    return sched_core.snapshot(window=window, force=force)
