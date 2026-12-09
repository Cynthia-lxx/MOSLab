# -*- coding: utf-8 -*-
"""REST layer for wsview (page-level working-set inspection; thin forwarding,
same pattern as api/addrspace.py: errors are raised directly).

- GET /overview?pid=      quick layer (ms-scale QueryWorkingSet aggregates)
- GET /scan?pid=&refresh= deep layer (explicit trigger; cached in core per pid)
- GET /status?pid=        whether a cached deep scan exists (cheap peek)
"""
from fastapi import APIRouter, Query

from moslab.core import wsview

router = APIRouter()


@router.get("/overview")
def get_overview(pid: int = Query(...)):
    return wsview.overview(pid)


@router.get("/scan")
def get_scan(pid: int = Query(...), refresh: bool = False):
    return wsview.scan(pid, refresh=refresh)


@router.get("/status")
def get_status(pid: int = Query(...)):
    cached = wsview.scan_cached(pid)
    return {"pid": pid, "cached": cached is not None, "ts": cached["ts"] if cached else None}
