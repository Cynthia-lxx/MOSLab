"""MOSLab API package — FastAPI app factory and routers (thin layer only).

Currently registered routers: system (/info, /health fingerprint and health
checks) + app (settings read/write, log SSE). NT-experiment routers (pe /
ntobj / winapi) are kept in this package alongside core as ready-to-use
"callable resources" (pe.py / ntobj.py / winapi.py) but are not registered in
create_app and not shown in the frontend navigation — enable them via
include_router below when needed.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from moslab.core.errors import MoslabError
from moslab.core.errors import NotFoundError

from . import addrspace as addrspace_api
from . import app as app_api
from . import procs as procs_api
from . import sched as sched_api
from . import sharedmem as sharedmem_api
from . import shell as shell_api
from . import sync as sync_api
from . import syscalls as syscalls_api
from . import system
from . import winapi as winapi_api
from . import wslab as wslab_api
from . import wsview as wsview_api

from moslab.core import bootlog

bootlog.mark("API route module imports")

WEB_DIR = Path(__file__).resolve().parent.parent / "web"


def create_app() -> FastAPI:
    app = FastAPI(
        title="MOSLab",
        version="0.1.0",
        description="Local lab toolkit served over loopback (browser and/or embedded GUI client)",
    )

    bootlog.mark("App skeleton created")
    app.include_router(system.router, prefix="/api/system", tags=["system"])
    app.include_router(syscalls_api.router, prefix="/api/syscalls", tags=["syscalls"])
    app.include_router(app_api.router, prefix="/api/app", tags=["app"])
    app.include_router(shell_api.router)
    app.include_router(winapi_api.router, prefix="/api/winapi", tags=["winapi"])
    app.include_router(addrspace_api.router, prefix="/api/addrspace", tags=["addrspace"])
    app.include_router(procs_api.router, prefix="/api/procs", tags=["procs"])
    app.include_router(sync_api.router, prefix="/api/sync", tags=["sync"])
    app.include_router(sched_api.router, prefix="/api/sched", tags=["sched"])
    app.include_router(wsview_api.router, prefix="/api/mm/wsview", tags=["mm-wsview"])
    app.include_router(wslab_api.router, prefix="/api/mm/wslab", tags=["mm-wslab"])
    app.include_router(sharedmem_api.router, prefix="/api/mm/sharedmem", tags=["mm-sharedmem"])
    bootlog.mark("Core routes mounted")

    @app.get("/api/boot")
    def boot_progress():
        """Boot phase details: the boot progress UI and boot window render per-phase timings from this."""
        return bootlog.snapshot()

    @app.exception_handler(MoslabError)
    async def moslab_error_handler(_: Request, exc: MoslabError) -> JSONResponse:
        status = 404 if isinstance(exc, NotFoundError) else 400
        return JSONResponse(status_code=status, content={"error": exc.to_dict()})

    @app.middleware("http")
    async def cache_headers(request: Request, call_next):
        response = await call_next(request)
        # Local single-user tool: always no-store. Old entries without cache
        # headers get reused long-term by Chrome's heuristic cache (without
        # revalidating against the origin), so after a change the browser
        # serves stale CSS/JS and it "looks like the change didn't take
        # effect" (a lesson learned in NTLab).
        response.headers["Cache-Control"] = "no-store"
        return response

    # SPA: index at root, everything else static
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
    bootlog.mark("Static assets mounted")

    @app.on_event("startup")
    def _boot_finish() -> None:
        bootlog.finish()

    return app
