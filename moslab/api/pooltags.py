"""Pool-tag observatory routes (thin layer over core.pooltags).

All endpoints are explicit requests from the pool tags page: enumeration is
a millisecond-scale read-only NtQuerySystemInformation call, but the page
refreshes on demand (button) instead of polling. The baseline is in-process
state; DELETE clears it.
"""

from __future__ import annotations

from fastapi import APIRouter

from moslab.core import pooltags

router = APIRouter()


@router.get("")
def pooltags_status() -> dict:
    return pooltags.status()


@router.post("/baseline")
def pooltags_set_baseline() -> dict:
    return pooltags.set_baseline()


@router.delete("/baseline")
def pooltags_clear_baseline() -> dict:
    return pooltags.clear_baseline()
