"""Physical drives routes (thin layer over core.diskio, MOS 5.4)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from moslab.core import diskio

router = APIRouter()


class _WriteBody(BaseModel):
    chunks: int = Field(64, ge=8, le=512)
    chunk_kb: int = 64


class _WriteBenchBody(BaseModel):
    block_kb: int = Field(1024)
    queue: int = Field(8, ge=1, le=32)
    threads: int = Field(1, ge=1, le=8)
    random: bool = False
    pattern: str = "random"
    duration: int = Field(5, ge=1, le=30)
    runs: int = Field(1, ge=1, le=3)
    size_mib: int = Field(1024)


@router.get("/drives")
def get_drives(force: bool = False):
    return diskio.drives(force)


@router.get("/health")
def get_health(index: int):
    return diskio.health(index)


@router.post("/write")
def post_write(body: _WriteBody):
    return diskio.write_semantics(chunks=body.chunks, chunk_kb=body.chunk_kb)


@router.post("/writebench")
def post_writebench(body: _WriteBenchBody):
    return diskio.write_bench(block_kb=body.block_kb, queue=body.queue,
                              threads=body.threads, random=body.random,
                              pattern=body.pattern, duration=body.duration,
                              runs=body.runs, size_mib=body.size_mib)
