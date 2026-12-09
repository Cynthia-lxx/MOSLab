"""MOSLab API package — FastAPI app factory and routers (thin layer only).

当前注册的 router：system（/info、/health 指纹与健康检查）+ app（设置读写、日志 SSE）。
NT 实验相关 router（pe / ntobj / winapi）已随 core 一起作为「可调用资源」备用
放置在本包内（pe.py / ntobj.py / winapi.py），但不在 create_app 中注册、
前端导航也不体现——需要时在下方 include_router 即可启用。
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
from . import shell as shell_api
from . import sync as sync_api
from . import syscalls as syscalls_api
from . import system
from . import winapi as winapi_api

from moslab.core import bootlog

bootlog.mark("API 路由模块导入")

WEB_DIR = Path(__file__).resolve().parent.parent / "web"


def create_app() -> FastAPI:
    app = FastAPI(
        title="MOSLab",
        version="0.1.0",
        description="Local lab toolkit served over loopback (browser and/or embedded GUI client)",
    )

    bootlog.mark("应用骨架创建")
    app.include_router(system.router, prefix="/api/system", tags=["system"])
    app.include_router(syscalls_api.router, prefix="/api/syscalls", tags=["syscalls"])
    app.include_router(app_api.router, prefix="/api/app", tags=["app"])
    app.include_router(shell_api.router)
    app.include_router(winapi_api.router, prefix="/api/winapi", tags=["winapi"])
    app.include_router(addrspace_api.router, prefix="/api/addrspace", tags=["addrspace"])
    app.include_router(procs_api.router, prefix="/api/procs", tags=["procs"])
    app.include_router(sync_api.router, prefix="/api/sync", tags=["sync"])
    app.include_router(sched_api.router, prefix="/api/sched", tags=["sched"])
    bootlog.mark("核心路由挂载")

    @app.get("/api/boot")
    def boot_progress():
        """启动阶段明细：启动进度界面与启动窗口按此渲染各阶段耗时。"""
        return bootlog.snapshot()

    @app.exception_handler(MoslabError)
    async def moslab_error_handler(_: Request, exc: MoslabError) -> JSONResponse:
        status = 404 if isinstance(exc, NotFoundError) else 400
        return JSONResponse(status_code=status, content={"error": exc.to_dict()})

    @app.middleware("http")
    async def cache_headers(request: Request, call_next):
        response = await call_next(request)
        # 本地单用户工具：一律 no-store。无缓存头的旧条目会被 Chrome 启发式
        # 缓存长期复用（不回源 revalidate），改版后浏览器吃旧 CSS/JS 出现
        # 「明明改了却没生效」的假象（NTLab 实录教训）。
        response.headers["Cache-Control"] = "no-store"
        return response

    # SPA: index at root, everything else static
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
    bootlog.mark("静态资源挂载")

    @app.on_event("startup")
    def _boot_finish() -> None:
        bootlog.finish()

    return app
