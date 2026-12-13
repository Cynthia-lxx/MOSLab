"""Physical drives routes (thin layer over core.diskio, MOS 5.4)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from moslab.core import diskio

router = APIRouter()


class _WriteBody(BaseModel):
    chunks: int = Field(64, ge=8, le=512)
    chunk_kb: int = 64


@router.get("/drives")
def get_drives(force: bool = False):
    return diskio.drives(force)


@router.get("/health")
def get_health(index: int):
    return diskio.health(index)


@router.post("/write")
def post_write(body: _WriteBody):
    return diskio.write_semantics(chunks=body.chunks, chunk_kb=body.chunk_kb)
