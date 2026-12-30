"""MOSLab API package — FastAPI app factory and routers (thin layer only).

Currently registered routers: system (/info, /health fingerprint and health
checks) + app (settings read/write, log SSE). NT-experiment routers (pe /
ntobj / winapi) are kept in this package alongside core as ready-to-use
"callable resources" (pe.py / ntobj.py / winapi.py) but are not registered in
create_app and not shown in the frontend navigation — enable them via
include_router below when needed.
"""

from __future__ import annotations

import importlib
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from moslab.core.errors import MoslabError
from moslab.core.errors import NotFoundError
from moslab.core import bootlog

bootlog.mark("FastAPI stack imports")

# Route modules import one by one with a per-module mark: the multi-second import
# phase (the bulk of boot time) then streams into the boot splash phase by phase
# with a known total, instead of one lump "API route module imports" mark.
_ROUTE_MODULES = [
    ("addrspace", "addrspace_api"), ("app", "app_api"), ("clock", "clock_api"),
    ("crashlab", "crashlab_api"),
    ("diskio", "diskio_api"), ("fs", "fs_api"), ("inputdisp", "inputdisp_api"),
    ("iodev", "iodev_api"),
    ("pe", "pe_api"),
    ("procs", "procs_api"), ("reslimit", "reslimit_api"), ("sched", "sched_api"), ("sharedmem", "sharedmem_api"),
    ("pooltags", "pooltags_api"),
    ("dlock", "dlock_api"),
    ("shell", "shell_api"), ("sync", "sync_api"), ("syscalls", "syscalls_api"),
    ("system", "system"), ("vmpaging", "vmpaging_api"), ("winapi", "winapi_api"),
    ("wslab", "wslab_api"), ("wsview", "wsview_api"), ("power", "power_api"),
]
# +7: client dependency imports, FastAPI stack, app skeleton, core routes,
# static assets, server thread ready, backend ready
bootlog.expect(len(_ROUTE_MODULES) + 7)
for _module, _attr in _ROUTE_MODULES:
    globals()[_attr] = importlib.import_module("." + _module, __name__)
    bootlog.mark("Route module " + _module)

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
    app.include_router(fs_api.router, prefix="/api/fs", tags=["fs"])
    app.include_router(shell_api.router)
    app.include_router(winapi_api.router, prefix="/api/winapi", tags=["winapi"])
    app.include_router(addrspace_api.router, prefix="/api/addrspace", tags=["addrspace"])
    app.include_router(procs_api.router, prefix="/api/procs", tags=["procs"])
    app.include_router(sync_api.router, prefix="/api/sync", tags=["sync"])
    app.include_router(sched_api.router, prefix="/api/sched", tags=["sched"])
    app.include_router(wsview_api.router, prefix="/api/mm/wsview", tags=["mm-wsview"])
    app.include_router(wslab_api.router, prefix="/api/mm/wslab", tags=["mm-wslab"])
    app.include_router(sharedmem_api.router, prefix="/api/mm/sharedmem", tags=["mm-sharedmem"])
    app.include_router(vmpaging_api.router, prefix="/api/mm/vmpaging", tags=["mm-vmpaging"])
    app.include_router(clock_api.router, prefix="/api/clock", tags=["clock"])
    app.include_router(iodev_api.router, prefix="/api/iodev", tags=["iodev"])
    app.include_router(pe_api.router, prefix="/api/pe", tags=["pe"])
    app.include_router(diskio_api.router, prefix="/api/diskio", tags=["diskio"])
    app.include_router(inputdisp_api.router, prefix="/api/inputdisp", tags=["inputdisp"])
    app.include_router(power_api.router, prefix="/api/power", tags=["power"])
    app.include_router(dlock_api.router, prefix="/api/dlock", tags=["dlock"])
    app.include_router(reslimit_api.router, prefix="/api/reslimit", tags=["reslimit"])
    app.include_router(crashlab_api.router, prefix="/api/crashlab", tags=["crashlab"])
    app.include_router(pooltags_api.router, prefix="/api/pooltags", tags=["pooltags"])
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
