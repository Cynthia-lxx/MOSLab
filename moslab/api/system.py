"""System info / health check / shell-out helpers."""

from __future__ import annotations

import os
import platform
import subprocess
import sys
import threading
import time

from fastapi import APIRouter
from pydantic import BaseModel

from moslab import __version__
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
