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

from moslab.core import crashdump, mosfault, nmfwrap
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
        nmfwrap.log_refusal("crash", "server token is not elevated")
        raise MoslabError("not_elevated", "crash needs an admin token")
    return nmfwrap.run_crash(body.type)


@router.post("/hang")
def nmf_hang(body: TriggerBody) -> dict:
    if not body.confirm:
        raise MoslabError("confirm_missing", "hang needs confirm=true after arming")
    if not is_admin():
        nmfwrap.log_refusal("hang", "server token is not elevated")
        raise MoslabError("not_elevated", "hang needs an admin token")
    return nmfwrap.run_hang(body.type)


@router.get("/nmf/log")
def nmf_cli_log() -> dict:
    return {"items": nmfwrap.cli_log()}


# ---- mosfault (self-developed driver channel) ----
# The leak rate is capped here as the incident-nmf-leak.md guard: the server
# side refuses anything beyond 64 MB/s so a runaway request can never drain
# the pool at arbitrary speed. Longer/dangerous runs stay a manual decision
# for the user inside these bounds.

MOSF_RATE_CAP_KBS = 65536


class MosfLeakBody(BaseModel):
    kind: int          # 1 = paged, 2 = nonpaged
    rate_kb_s: int
    duration_s: int    # 0 = until stopped


@router.get("/mosfault")
def mosf_state() -> dict:
    return mosfault.state()


@router.post("/mosfault/install")
def mosf_install() -> dict:
    if not is_admin():
        raise MoslabError("not_elevated", "installing a kernel service needs an admin token")
    return mosfault.install()


@router.post("/mosfault/remove")
def mosf_remove() -> dict:
    if not is_admin():
        raise MoslabError("not_elevated", "removing a kernel service needs an admin token")
    return mosfault.remove()


@router.post("/mosfault/leak")
def mosf_leak(body: MosfLeakBody) -> dict:
    if not is_admin():
        raise MoslabError("not_elevated", "the driver requires an admin token")
    if body.kind not in (1, 2):
        raise MoslabError("bad_leak_kind", "leak kind is 1 (paged) or 2 (nonpaged)",
                          {"kind": body.kind})
    if body.rate_kb_s > MOSF_RATE_CAP_KBS:
        raise MoslabError("rate_capped", f"rate is capped at {MOSF_RATE_CAP_KBS} KB/s",
                          {"rate_kb_s": body.rate_kb_s, "cap": MOSF_RATE_CAP_KBS})
    return mosfault.leak_start(body.kind, body.rate_kb_s, body.duration_s)


@router.post("/mosfault/leak-stop")
def mosf_leak_stop() -> dict:
    return mosfault.leak_stop()


@router.post("/mosfault/crash")
def mosf_crash(body: TriggerBody) -> dict:
    if not body.confirm:
        raise MoslabError("confirm_missing", "crash needs confirm=true after arming")
    if not is_admin():
        raise MoslabError("not_elevated", "the driver requires an admin token")
    return mosfault.crash_builtin(body.type)


@router.post("/mosfault/hang")
def mosf_hang(body: TriggerBody) -> dict:
    if not body.confirm:
        raise MoslabError("confirm_missing", "hang needs confirm=true after arming")
    if not is_admin():
        raise MoslabError("not_elevated", "the driver requires an admin token")
    return mosfault.hang(body.type)


@router.get("/mosfault/hang-proc")
def mosf_hang_proc() -> dict:
    return mosfault.hang_child_status()


@router.post("/mosfault/hang-kill")
def mosf_hang_kill() -> dict:
    return mosfault.hang_child_kill()


# Per-machine driver setup (cert install / signing / testsigning). The UAC
# prompt on the interactive desktop is the privilege gate, so these two are
# deliberately NOT admin-gated at the API level.

@router.get("/mosfault/setup")
def mosf_setup_state() -> dict:
    return mosfault.setup_state()


@router.post("/mosfault/setup")
def mosf_setup_run() -> dict:
    return mosfault.run_setup()
