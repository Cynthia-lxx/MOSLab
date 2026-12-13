"""Power management routes (thin layer over core.power, MOS 5.8)."""

from __future__ import annotations

from fastapi import APIRouter

from moslab.core import power

router = APIRouter()


@router.get("/status")
def get_status():
    return power.status()


@router.get("/capabilities")
def get_capabilities():
    return power.capabilities()


@router.get("/timeouts")
def get_timeouts():
    return power.timeouts()


@router.get("/schemes")
def get_schemes():
    return power.schemes()
