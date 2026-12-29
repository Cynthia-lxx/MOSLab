"""Resource-exhaustion routes (thin layer over core.reslimit).

Start endpoints are deliberately explicit POSTs (no polling path ever
launches a stress run); the caps enforced in core are re-checked here
by the same validators, and AWE/large-page vectors need an elevated
server token (SeLockMemoryPrivilege).
"""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from moslab.core import reslimit
from moslab.core.elevate import is_admin

router = APIRouter()


class StartBody(BaseModel):
    vector: str
    params: dict = {}
    confirm: bool = False


class StopBody(BaseModel):
    id: str | None = None


@router.get("")
def reslimit_status() -> dict:
    return reslimit.status(elevated=is_admin())


@router.post("/start")
def reslimit_start(body: StartBody) -> dict:
    return reslimit.start(body.vector, body.params, elevated=is_admin(),
                          confirm=body.confirm)


@router.post("/stop")
def reslimit_stop(body: StopBody) -> dict:
    if body.id:
        return reslimit.stop(body.id)
    return reslimit.stop_all()
