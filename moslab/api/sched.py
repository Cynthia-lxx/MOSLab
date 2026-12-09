# -*- coding: utf-8 -*-
"""调度版块的 REST 层（薄转发，范式同 api/sync.py）。"""
from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import sched as sched_core

router = APIRouter()


class SelfOpBody(BaseModel):
    target: str          # proc | thread
    op: str              # class | boost | affinity | priority
    value: int | str | bool
    key: int | None = None   # target=thread 时的 tid


@router.get("/topo")
def get_topo():
    """快层：核拓扑 + 每核占用率（毫秒级，可自动调用）。"""
    return sched_core.topology()


@router.get("/self")
def get_self():
    """快层：本服务进程调度状态（class/boost/affinity/线程相对优先级）。"""
    return sched_core.self_state()


@router.post("/self/op")
def post_self_op(body: SelfOpBody):
    """实验台操作（写自身进程），返回最新状态。"""
    return sched_core.self_op(body.target, body.op, body.value, body.key)


@router.get("/snapshot")
def get_snapshot(
    window: float = Query(1.0, ge=0.3, le=3.0, description="差分窗口秒数"),
    force: bool = Query(False, description="强制重扫（绕过 TTL 缓存）"),
):
    """深扫（手动触发）：窗口内全系统线程 CPU 时间差分排行。"""
    return sched_core.snapshot(window=window, force=force)
