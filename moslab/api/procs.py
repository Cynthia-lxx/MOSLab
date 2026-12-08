# -*- coding: utf-8 -*-
"""进程与线程版块的 REST 层（薄转发，范式同 api/addrspace.py：错误直接 raise）。"""
from fastapi import APIRouter, Query

from moslab.core.procs import image_info, snapshot, threads

router = APIRouter()


@router.get("/list")
def get_snapshot():
    """快层：全量进程快照（树由前端按 ppid 自建）。"""
    return snapshot()


@router.get("/threads")
def get_threads(pid: int = Query(...)):
    """深层：指定进程的线程详情 + 起始地址模块归属。"""
    return threads(pid)


@router.get("/image")
def get_image(pid: int = Query(...)):
    """按需：映像文件检视（路径 + 文件元数据，用户单点才调用）。"""
    return image_info(pid)
