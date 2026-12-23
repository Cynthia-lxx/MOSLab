"""Input & display routes (thin layer over core.inputdisp, MOS 5.6 + 5.7)."""

from __future__ import annotations

from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import inputdisp

router = APIRouter()


@router.post("/rawinput/start")
def post_raw_start():
    return inputdisp.raw_start()


@router.post("/rawinput/stop")
def post_raw_stop():
    return inputdisp.raw_stop()


@router.get("/rawinput/events")
def get_raw_events(since: int = 0, limit: int = Query(500, ge=1, le=1000)):
    return inputdisp.raw_events(since, limit)


@router.get("/rawinput/state")
def get_raw_state():
    return inputdisp.raw_state()


@router.get("/hid")
def get_hid():
    return inputdisp.hid()


@router.get("/monitors")
def get_monitors():
    return inputdisp.monitors()


@router.get("/rdp")
def get_rdp():
    return inputdisp.rdp()


@router.post("/inject/move")
def post_inject_move():
    return inputdisp.inject_move()


@router.post("/inject/key")
def post_inject_key():
    return inputdisp.inject_key()
