"""Devices & drivers routes (thin layer over core.iodev, MOS 5.1 + 5.3)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from moslab.core import iodev

router = APIRouter()


class _ResBody(BaseModel):
    force: bool = False


class _ModBody(BaseModel):
    force: bool = False


@router.get("/tree")
def get_tree(parent: str | None = None, limit: int = 200):
    return iodev.tree(parent, limit)


@router.get("/resources")
def get_resources(force: bool = False):
    return iodev.resources(force)


@router.get("/modules")
def get_modules(force: bool = False):
    return iodev.kernel_modules(force)


@router.get("/device")
def get_device(iid: str):
    return iodev.device_detail(iid)
