r"""MOSLab entry point.

Usage: .venv\Scripts\python.exe main.py [--gui] [--port 8766] [--host 127.0.0.1] [--no-browser]
Binds 127.0.0.1 only — never expose this to a network.

默认入口 = 纯服务器模式（backend + 自动开浏览器）；--gui 切换为内嵌
pywebview/WebView2 桌面客户端。GUI 与服务器两种形态均可随时选择。
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import webbrowser

import webview  # noqa: F401  # 顶层导入：fspack AppType 推断需见 webview → GUI（无控制台 loader）

from moslab.core import bootlog   # 尽早导入：t0 ≈ 进程起点，后续打点以此为基准

bootlog.mark("入口与依赖模块导入")

from moslab.core import appsettings

bootlog.mark("核心配置加载")
# uvicorn 与 moslab.api 是重依赖（FastAPI 全路由），仅纯服务器模式需要；
# GUI 模式下它们由 clientapp 的后台启动线程导入（启动进度可见），顶层导入
# 会把「命令 → 首个窗口」的延迟拉长数秒。

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766


def run_server(host: str, port: int, color: bool, open_browser: bool) -> None:
    import uvicorn

    from moslab.api import create_app
    from moslab.core.loghub import build_log_config

    if host != DEFAULT_HOST:
        print("WARNING: MOSLab is a local research tool; binding non-loopback is discouraged.")
    app = create_app()
    os.environ["MOSLAB_PORT"] = str(port)   # 设置页展示「当前监听」用
    url = f"http://{host}:{port}/"
    snap = bootlog.snapshot()
    print(f"[boot {snap['totalMs'] / 1000:.2f}s] 后端就绪（{len(snap['phases'])} 个阶段）")
    print(f"MOSLab → {url}  (终端彩色: {'开' if color else '关'})")
    if open_browser:
        webbrowser.open(url)
    uvicorn.run(app, host=host, port=port, log_level="info",
                use_colors=color, log_config=build_log_config())


def main() -> None:
    # 打包 EXE 的 worker 模式：core/winapi.py 以 [exe, "--moslab-worker"] 拉起，
    # stdin/stdout 各一行 JSON（协议见 moslab/core/winapi_worker.py）
    if "--moslab-worker" in sys.argv:
        from moslab.core.winapi_worker import main as worker_main
        worker_main()
        return

    parser = argparse.ArgumentParser(description="MOSLab local server / client")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=None,
                        help=f"覆盖设置文件中的端口（默认 {DEFAULT_PORT}）")
    parser.add_argument("--gui", action="store_true",
                        help="内嵌客户端模式（pywebview 窗口；默认为纯服务器 + 自动开浏览器）")
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    args = parser.parse_args()

    settings = appsettings.load()
    port = args.port if args.port is not None else int(settings["port"])
    color = bool(settings["color_terminal"])

    if args.gui:
        try:
            from moslab.clientapp import main as client_main
        except ImportError:
            print("pywebview 未安装，回退到纯服务器模式。安装客户端依赖："
                  ".venv\\Scripts\\pip.exe install pywebview")
        else:
            client_main(port=port)
            return

    open_browser = (not args.no_browser) and bool(settings["open_browser"])
    run_server(args.host, port, color, open_browser)


if __name__ == "__main__":
    main()
