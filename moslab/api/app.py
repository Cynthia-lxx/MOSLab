"""Application-level endpoints: settings read/write + terminal log mirror SSE (used by the settings page).

After a POST save, the caller decides how to apply the change:
- Client (pywebview) hot-applies it via js_api (port change = restart the
  service thread, console toggle = restart the process with pythonw/py)
- Pure browser mode: settings are persisted and take effect after MOSLab restarts
"""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from moslab.core import appsettings

router = APIRouter()


@router.get("/settings")
def get_settings() -> dict:
    s = appsettings.load()
    return {
        "settings": s,
        "effective": {
            "console_attached": _console_attached(),
            "is_client": _in_client(),
            "current_port": _current_port(),
        },
    }


def _current_port() -> int | None:
    """Port of the running service (injected via MOSLAB_PORT by the launcher; unknown if not set)."""
    import os

    v = os.environ.get("MOSLAB_PORT")
    try:
        return int(v) if v else None
    except ValueError:
        return None


@router.get("/logs/stream")
async def logs_stream(request: Request) -> StreamingResponse:
    """Terminal log mirror (SSE): replays the last 200 lines then pushes live; ANSI-colored text is sent as-is."""
    from moslab.core.loghub import hub

    async def gen():
        seq = 0
        backlog = hub.after(0)[-200:]
        for s, _ts, text in backlog:
            seq = s
            yield f"data: {json.dumps({'seq': s, 'text': text}, ensure_ascii=False)}\n\n"
        while True:
            if await request.is_disconnected():
                return
            # hub.wait is a blocking threading.Event call; push it to a thread
            # pool to avoid stalling the event loop
            await asyncio.to_thread(hub.wait, seq, 0.4)
            for s, _ts, text in hub.after(seq):
                seq = s
                yield f"data: {json.dumps({'seq': s, 'text': text}, ensure_ascii=False)}\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"X-Accel-Buffering": "no"})


@router.post("/settings")
def post_settings(body: dict) -> dict:
    saved = appsettings.save(body)
    return {"settings": saved, "message": "Saved"}


def _console_attached() -> bool:
    """Whether the current process has a console window (actual py vs pyw state)."""
    try:
        import ctypes

        return ctypes.windll.kernel32.GetConsoleWindow() != 0
    except Exception:
        return True


def _in_client() -> bool:
    """Whether running inside the embedded browser client (determined via environment variable)."""
    import os

    return os.environ.get("MOSLAB_CLIENT") == "1"
