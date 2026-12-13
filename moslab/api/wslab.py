# -*- coding: utf-8 -*-
"""REST layer for wslab (working-set behavior lab; thin forwarding, same pattern
as api/addrspace.py). Read endpoints are millisecond-scale; write endpoints
(trim / limits) act only on the explicitly requested pid, locking is
self-process only by design (no cross-process VirtualLock exists).
"""
from fastapi import APIRouter, Query

from moslab.core import wslab

router = APIRouter()


@router.get("/snapshot")
def get_snapshot(pid: int = Query(...)):
    return wslab.snapshot(pid)


@router.get("/system")
def get_system():
    return wslab.system_info()


@router.get("/lock")
def get_lock():
    return wslab.lock_state()


@router.post("/trim")
def post_trim(pid: int = Query(...)):
    return wslab.trim(pid)


@router.post("/limits")
def post_limits(pid: int = Query(...), min_bytes: int = Query(...), max_bytes: int = Query(...)):
    return wslab.set_limits(pid, min_bytes, max_bytes)


@router.post("/lock")
def post_lock(action: str = Query(...), size_mb: int = 8):
    if action == "alloc":
        return wslab.alloc_lock(size_mb)
    if action == "free":
        return wslab.unlock_free()
    from moslab.core.errors import MoslabError
    raise MoslabError("wsl_bad_action", "action must be alloc or free")
