# -*- coding: utf-8 -*-
"""Address Space 只读检查器的 REST 层（薄转发，范式同 api/shell.py：错误直接 raise）。"""
from fastapi import APIRouter, Query

from moslab.core.addrspace import hex_preview, list_processes, regions, summary
from moslab.core.errors import MoslabError

router = APIRouter()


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
    try:
        return hex_preview(pid, int(addr, 16), length)
    except ValueError as exc:
        raise MoslabError("as_bad_addr", "地址格式无效（需十六进制）") from exc
