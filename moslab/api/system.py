"""System info / health check / shell-out helpers."""

from __future__ import annotations

import os
import platform
import subprocess
import sys
import threading
import time

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from moslab import __version__
from moslab.core import userdb
from moslab.core.elevate import is_admin, spawn_elevated
from moslab.core.errors import MoslabError

router = APIRouter()


@router.get("/info")
def system_info() -> dict:
    win = sys.getwindowsversion()
    return {
        "moslab": __version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "node": platform.node(),
        "build": f"{win.major}.{win.minor}.{win.build}",
        "admin": is_admin(),
    }


@router.get("/health")
def health() -> dict:
    return {"ok": True}


@router.post("/elevate")
def elevate() -> dict:
    """Relaunch the server through UAC. The current process exits right after
    the reply; the elevated replacement binds the same port once this one is
    gone (--wait-pid handshake), and the page reconnects by polling."""
    if is_admin():
        return {"admin": True, "restarting": False}
    spawn_elevated()

    def _exit_soon() -> None:
        time.sleep(1.5)
        os._exit(0)

    threading.Thread(target=_exit_soon, daemon=True).start()
    return {"admin": False, "restarting": True}


class ExploreBody(BaseModel):
    path: str


@router.post("/explore")
def explore(body: ExploreBody) -> dict:
    """Locate a local file/directory in Explorer (harmless shell-out, explorer /select only)."""
    path = os.path.abspath(body.path)
    if not os.path.exists(path):
        raise MoslabError("sys_path_missing", "The file does not exist")
    subprocess.Popen(["explorer", f"/select,{path}"])
    return {"ok": True, "path": path}


def _wallpaper_path() -> str | None:
    """Active desktop wallpaper file (SPI_GETDESKWALLPAPER; usually the
    transcoded copy Windows keeps in %APPDATA%)."""
    import ctypes

    SPI_GETDESKWALLPAPER = 0x0073
    buf = ctypes.create_unicode_buffer(520)
    if not ctypes.windll.user32.SystemParametersInfoW(SPI_GETDESKWALLPAPER, 520, buf, 0):
        return None
    return buf.value or None


@router.get("/wallpaper")
def wallpaper(request: "Request"):
    """Current desktop wallpaper image. The web acrylic layer blurs this as
    its backdrop, the same source the OS compositor samples. ETag is derived
    from path+mtime so the browser re-fetches only when the user changes it."""
    from fastapi.responses import FileResponse

    path = _wallpaper_path()
    if not path or not os.path.isfile(path):
        return Response(status_code=404)
    st = os.stat(path)
    etag = f'"wp-{st.st_size:x}-{st.st_mtime_ns:x}"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})
    return FileResponse(path, headers={"ETag": etag, "Cache-Control": "no-cache"})


class _UsageBody(BaseModel):
    route: str


@router.post("/usage")
def post_usage(body: _UsageBody) -> dict:
    """Record one page navigation (quick-start tile frequency source)."""
    return userdb.record_page_usage(body.route)


@router.get("/usage/top")
def get_usage_top(limit: int = 8) -> dict:
    """Most-visited pages; the home screen turns this into frequency-ordered
    tiles once the total crosses its familiarity threshold."""
    return userdb.top_page_usage(limit)
