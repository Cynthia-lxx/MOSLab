# -*- coding: utf-8 -*-
"""REST layer for sharedmem (shared memory & mapped-file lab; thin forwarding,
same pattern as api/wslab.py). Section and file-map writes stay inside the
service process; the cross-process side is the resident peer helper child.
Module/I&D views forward to wsview deep-scan aggregates (explicit refresh)."""
from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import sharedmem

router = APIRouter()


class SectionCreateBody(BaseModel):
    name: str
    size_pages: int = 16


class SectionWriteBody(BaseModel):
    name: str
    text: str
    touch: bool = False


class NameBody(BaseModel):
    name: str


class FileMapBody(BaseModel):
    path: str
    size_mb: float = 1.0


class FileWriteBody(BaseModel):
    text: str


@router.post("/section/create")
def post_section_create(body: SectionCreateBody):
    return sharedmem.section_create(body.name, body.size_pages)


@router.post("/section/close")
def post_section_close(body: NameBody):
    return sharedmem.section_close(body.name)


@router.get("/section/state")
def get_section_state(name: str = Query(...)):
    return sharedmem.section_info(name)


@router.post("/section/write")
def post_section_write(body: SectionWriteBody):
    return sharedmem.section_write(body.name, body.text, body.touch)


@router.post("/peer/start")
def post_peer_start(body: NameBody):
    return sharedmem.peer_start(body.name)


@router.post("/peer/stop")
def post_peer_stop(body: NameBody):
    return sharedmem.peer_stop(body.name)


@router.post("/file/map")
def post_file_map(body: FileMapBody):
    return sharedmem.file_map(body.path, body.size_mb)


@router.get("/file/state")
def get_file_state():
    return sharedmem.file_state()


@router.post("/file/write")
def post_file_write(body: FileWriteBody):
    return sharedmem.file_write(body.text)


@router.post("/file/close")
def post_file_close():
    return sharedmem.file_close()


@router.get("/modules/compare")
def get_modules_compare(pids: str = Query(...), refresh: bool = False):
    pid_list = []
    for part in pids.split(","):
        part = part.strip()
        if part:
            try:
                pid_list.append(int(part))
            except ValueError:
                pass
    if not pid_list:
        from moslab.core.errors import MoslabError
        raise MoslabError("sm_bad_pids", "pids must be comma-separated PIDs")
    return sharedmem.modules_compare(pid_list, refresh)


@router.get("/idd")
def get_idd(pid: int = Query(...), refresh: bool = False):
    return sharedmem.idd(pid, refresh)
