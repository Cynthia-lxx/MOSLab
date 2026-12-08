# -*- coding: utf-8 -*-
"""同步对象版块的 REST 层（薄转发，范式同 api/procs.py）。"""
from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import sync as sync_core

router = APIRouter()


class LabOpBody(BaseModel):
    key: str
    op: str


@router.get("/lab")
def get_lab():
    """快层：实验台对象状态（毫秒级，可自动加载）。"""
    return sync_core.lab_state()


@router.post("/lab/op")
def post_lab_op(body: LabOpBody):
    """实验台操纵：执行 op 后返回最新状态。"""
    return sync_core.lab_op(body.key, body.op)


@router.get("/scan")
def get_scan(force: bool = Query(False, description="强制重扫（绕过 TTL 缓存）")):
    """深扫（手动触发）：全系统同步对象聚合。TTL 防连点。"""
    return sync_core.scan(force=force)


@router.get("/proc-handles")
def get_proc_handles(pid: int = Query(...)):
    """深层：指定进程的同步句柄明细（读扫描缓存）。"""
    return sync_core.proc_handles(pid)


@router.get("/handle")
def get_handle(
    pid: int = Query(...),
    handle: str = Query(..., description="句柄值，16 进制（如 0x8）或 10 进制"),
):
    """深层：单句柄检视（复制 + 对象名/状态，点击才调用）。"""
    value = int(handle, 16) if handle.lower().startswith("0x") else int(handle, 10)
    return sync_core.handle_info(pid, value)
