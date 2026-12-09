# -*- coding: utf-8 -*-
"""REST layer for the processes & threads section (thin forwarding, same pattern as api/addrspace.py: errors are raised directly)."""
from fastapi import APIRouter, Query

from moslab.core.procs import image_info, snapshot, threads

router = APIRouter()


@router.get("/list")
def get_snapshot():
    """Fast layer: full process snapshot (frontend builds the tree from ppid)."""
    return snapshot()


@router.get("/threads")
def get_threads(pid: int = Query(...)):
    """Deep layer: thread details for a process + start-address module attribution."""
    return threads(pid)


@router.get("/image")
def get_image(pid: int = Query(...)):
    """On demand: image file inspection (path + file metadata; called on single click)."""
    return image_info(pid)
