"""System info / health check / shell-out helpers."""

from __future__ import annotations

import os
import platform
import subprocess
import sys

from fastapi import APIRouter
from pydantic import BaseModel

from moslab import __version__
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
    }


@router.get("/health")
def health() -> dict:
    return {"ok": True}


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
