# -*- coding: utf-8 -*-
"""REST layer for vmpaging (MOS 3.3 virtual memory + 3.5.3 page size + 3.7
WOW64 segments; thin forwarding, same pattern as api/wslab.py). /pagesizes is
millisecond-scale; /wow64 spawns a short-lived 32-bit child and is therefore
explicit-trigger with a short server-side cache (compute discipline).
"""
from fastapi import APIRouter, Query

from moslab.core import vmpaging

router = APIRouter()


@router.get("/pagesizes")
def get_pagesizes():
    return vmpaging.pagesize_info()


@router.get("/wow64")
def get_wow64(refresh: bool = Query(False)):
    return vmpaging.wow64_selectors(refresh)
