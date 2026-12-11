# -*- coding: utf-8 -*-
"""REST layer for fileattr (MOS 4.1 files + structure dissection; thin
forwarding, same pattern as api/vmpaging.py). Meta/streams/links/mft are
millisecond-scale reads. The experiment endpoints mutate files the user
picked (the frontend confirms before calling) and keep exactly one held
handle server-side.
"""
from typing import Optional

from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import fs

router = APIRouter()


class _HoldBody(BaseModel):
    path: str
    share: str = "rw"


class _ProbeBody(BaseModel):
    path: str
    share: str = "rw"


class _RangeBody(BaseModel):
    offset: int = 0
    length: int = 64


class _ReadProbeBody(BaseModel):
    path: str
    offset: int = 0
    length: int = 64


class _WriteBody(BaseModel):
    path: str
    offset: int = 0
    data: str = ""
    truncate: bool = False


@router.get("/meta")
def get_meta(path: str = Query(...)):
    return fs.file_meta(path)


@router.get("/streams")
def get_streams(path: str = Query(...)):
    return {"streams": fs.streams(path)}


@router.get("/links")
def get_links(path: str = Query(...)):
    return fs.hardlinks(path)


@router.get("/reparse")
def get_reparse(path: str = Query(...)):
    return fs.reparse_info(path)


@router.get("/mft")
def get_mft(path: str = Query(...)):
    return fs.mft_record(path)


class _PickBody(BaseModel):
    kind: str = "file"


@router.post("/pick")
def post_pick(body: _PickBody):
    """Native file/folder dialog (server-side; full path). Blocks until the
    user picks or cancels, so the frontend disables the trigger button."""
    return fs.pick(body.kind)


@router.post("/experiment/hold")
def post_hold(body: _HoldBody):
    return fs.hold(body.path, body.share)


@router.post("/experiment/release")
def post_release():
    return fs.release()


@router.post("/experiment/probe")
def post_probe(body: _ProbeBody):
    return fs.probe_open(body.path, body.share)


@router.post("/experiment/lock")
def post_lock(body: _RangeBody):
    return fs.lock_region(body.offset, body.length)


@router.post("/experiment/unlock")
def post_unlock(body: _RangeBody):
    return fs.unlock_region(body.offset, body.length)


@router.post("/experiment/read_probe")
def post_read_probe(body: _ReadProbeBody):
    return fs.try_read(body.path, body.offset, body.length)


@router.post("/experiment/write")
def post_write(body: _WriteBody):
    return fs.write_bytes(body.path, body.offset, body.data, body.truncate)


@router.get("/experiment/read")
def get_read(path: str = Query(...), offset: int = Query(0), length: int = Query(fs.READ_WINDOW_MAX)):
    return fs.read_bytes(path, offset, length)
