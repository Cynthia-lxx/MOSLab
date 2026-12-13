"""Clocks & timers routes (thin layer over core.clock, MOS 5.5)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from moslab.core import clock

router = APIRouter()


class _SleepBody(BaseModel):
    count: int = 200
    period_ms: int | None = None


class _JitterBody(BaseModel):
    interval_ms: int = 10
    count: int = 50


@router.get("/sources")
def get_sources():
    return clock.sources()


@router.get("/resolution")
def get_resolution():
    return clock.resolution()


@router.post("/sleep")
def post_sleep(body: _SleepBody):
    return clock.sleep_experiment(body.count, body.period_ms)


@router.post("/jitter")
def post_jitter(body: _JitterBody):
    return clock.timer_jitter(body.interval_ms, body.count)
