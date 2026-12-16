# -*- coding: utf-8 -*-
"""REST layer for the processes & threads section (thin forwarding, same pattern as api/addrspace.py: errors are raised directly)."""
from fastapi import APIRouter, Query

from moslab.core.netinfo import connections
from moslab.core.procinfo import env, gdi, jobinfo, token, wsmeters
from moslab.core.procs import image_info, snapshot, threads
from moslab.core.threadstack import threadstack
from moslab.core.wininfo import windows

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


@router.get("/token")
def get_token(pid: int = Query(...)):
    """On demand: token view (integrity, elevation, groups, privileges)."""
    return token(pid)


@router.get("/env")
def get_env(pid: int = Query(...), limit: int = Query(200)):
    """On demand: environment block read via the PEB (wow64 targets through PEB32)."""
    data = env(pid)
    data["items"] = data["items"][:max(0, min(limit, 512))]
    return data


@router.get("/gdi")
def get_gdi(pid: int = Query(...)):
    """On demand: GDI/USER object counters (own-process detail adds a type histogram)."""
    return gdi(pid)


@router.get("/meters")
def get_meters(pid: int = Query(...)):
    """On demand: IO counters + pool quotas + working-set classification."""
    return wsmeters(pid)


@router.get("/job")
def get_job(pid: int = Query(...)):
    """On demand: job object membership and limits."""
    return jobinfo(pid)


@router.get("/connections")
def get_connections():
    """New section: all TCP/UDP endpoints with owning pid (ms-level query)."""
    return connections()


@router.get("/windows")
def get_windows():
    """New section: top-level windows with class/title/rect/style."""
    return windows()


@router.get("/threadstack")
def get_threadstack(pid: int = Query(...), tid: int = Query(...)):
    """On demand: one call-stack snapshot (the target thread is briefly
    suspended for the walk and resumed)."""
    return threadstack(pid, tid)
