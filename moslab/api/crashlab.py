"""Crash Lab routes: crash-dump configuration, pool-tag readouts and the
NotMyFault wrapper.

The dump-type write and the pool query are admin-gated by the OS itself
(registry ACL / query rights). The crash & hang endpoints bugcheck the
machine for real: they require an admin server token, NMF present and an
explicit confirm flag from the frontend, which itself sits behind armConfirm.
"""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from moslab.core import crashdump, nmfwrap
from moslab.core.elevate import is_admin
from moslab.core.errors import MoslabError

router = APIRouter()


@router.get("/nmf")
def nmf_detect() -> dict:
    out = nmfwrap.detect()
    out["admin"] = is_admin()
    return out


class NmfDirBody(BaseModel):
    path: str


@router.post("/nmf/dir")
def nmf_set_dir(body: NmfDirBody) -> dict:
    return nmfwrap.set_override_dir(body.path)


@router.get("/nmf/leak")
def nmf_leak_status() -> dict:
    return nmfwrap.leak_status()


class LeakBody(BaseModel):
    kind: int
    rate: str
    duration: int


@router.post("/nmf/leak")
def nmf_start_leak(body: LeakBody) -> dict:
    if not is_admin():
        raise MoslabError("not_elevated", "loading myfault.sys needs an admin token")
    return nmfwrap.start_leak(body.kind, body.rate, body.duration)


@router.post("/nmf/stop")
def nmf_stop() -> dict:
    return nmfwrap.stop_leak()


@router.get("/dump")
def dump_get() -> dict:
    return crashdump.dump_config()


class DumpKindBody(BaseModel):
    kind: str


@router.post("/dump")
def dump_set(body: DumpKindBody) -> dict:
    if not is_admin():
        raise MoslabError("not_elevated", "writing CrashControl needs an admin token")
    return crashdump.set_dump_type(body.kind)


@router.get("/pagefiles")
def pagefile_list() -> dict:
    return {"items": crashdump.pagefiles()}


@router.get("/pool")
def pool_readout() -> dict:
    return crashdump.pool_tags()


class TriggerBody(BaseModel):
    type: int
    confirm: bool = False


@router.post("/crash")
def nmf_crash(body: TriggerBody) -> dict:
    if not body.confirm:
        raise MoslabError("confirm_missing", "crash needs confirm=true after arming")
    if not is_admin():
        raise MoslabError("not_elevated", "crash needs an admin token")
    return nmfwrap.run_crash(body.type)


@router.post("/hang")
def nmf_hang(body: TriggerBody) -> dict:
    if not body.confirm:
        raise MoslabError("confirm_missing", "hang needs confirm=true after arming")
    if not is_admin():
        raise MoslabError("not_elevated", "hang needs an admin token")
    return nmfwrap.run_hang(body.type)
