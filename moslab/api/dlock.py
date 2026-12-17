"""Deadlock lab routes (thin layer over core.dlock, MOS 6.1-6.4.2 live)."""

from __future__ import annotations

from fastapi import APIRouter

from moslab.core import dlock, wer

router = APIRouter()


@router.post("/scene")
def post_scene(body: dict) -> dict:
    return dlock.spawn(
        body.get("scene", "mutex"),
        body.get("order", "reverse"),
        int(body.get("delay_ms", 300)),
        body.get("extra") or None,
    )


@router.get("/state")
def get_state() -> dict:
    return dlock.state()


@router.get("/observation")
def get_observation() -> dict:
    return dlock.observation()


@router.get("/wct")
def get_wct(tid: int | None = None) -> dict:
    return dlock.wct(tid)


@router.get("/inspect")
def get_inspect(pid: int, limit: int = 16) -> dict:
    """Cross-process wait-chain patrol (batch 4): walk a real process's
    threads; restricted threads are reported, not hidden."""
    return dlock.inspect_process(pid, limit)


@router.get("/wer")
def get_wer(limit: int = 200) -> dict:
    """Hang/crash archive from the Application channel (WER records),
    newest first — explicit request tier, no polling."""
    return wer.archive(limit)


@router.get("/detect")
def get_detect() -> dict:
    return dlock.detect()


@router.post("/recover")
def post_recover(body: dict) -> dict:
    action = body.get("action", "kill")
    if action != "kill":
        raise dlock.DlockError("unsupported recovery action", {"action": action})
    return dlock.kill()
