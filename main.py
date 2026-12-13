r"""MOSLab entry point.

Usage: .venv\Scripts\python.exe main.py [--gui] [--port 8766] [--host 127.0.0.1] [--no-browser]
Binds 127.0.0.1 only — never expose this to a network.

Default entry = pure server mode (backend + auto-open browser); --gui switches to the
embedded pywebview/WebView2 desktop client. Either form can be chosen at any time.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import webbrowser

import webview  # noqa: F401  # top-level import: fspack AppType inference needs to see webview -> GUI (console-less loader)

from moslab.core import bootlog   # import early: t0 ≈ process start; later marks use it as the baseline

bootlog.mark("Entry & dependency imports")

from moslab.core import appsettings

bootlog.mark("Core config load")
# uvicorn and moslab.api are heavy dependencies (full FastAPI routing) and are only
# needed in pure server mode; in GUI mode they are imported by clientapp's background
# startup thread (with visible boot progress) — a top-level import would add seconds
# to the "command -> first window" latency.

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766


def run_server(host: str, port: int, color: bool, open_browser: bool) -> None:
    import uvicorn

    from moslab.api import create_app
    from moslab.core.loghub import build_log_config

    if host != DEFAULT_HOST:
        print("WARNING: MOSLab is a local research tool; binding non-loopback is discouraged.")
    app = create_app()
    os.environ["MOSLAB_PORT"] = str(port)   # shown as the current listener on the settings page
    url = f"http://{host}:{port}/"
    snap = bootlog.snapshot()
    print(f"[boot {snap['totalMs'] / 1000:.2f}s] backend ready ({len(snap['phases'])} phases)")
    print(f"MOSLab → {url}  (colored terminal: {'on' if color else 'off'})")
    if open_browser:
        webbrowser.open(url)
    uvicorn.run(app, host=host, port=port, log_level="info",
                use_colors=color, log_config=build_log_config())


def main() -> None:
    # Worker mode of the packaged EXE: launched by core/winapi.py as [exe, "--moslab-worker"],
    # one JSON line each on stdin/stdout (protocol in moslab/core/winapi_worker.py)
    if "--moslab-worker" in sys.argv:
        from moslab.core.winapi_worker import main as worker_main
        worker_main()
        return

    parser = argparse.ArgumentParser(description="MOSLab local server / client")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=None,
                        help=f"override the port from the settings file (default {DEFAULT_PORT})")
    parser.add_argument("--gui", action="store_true",
                        help="embedded client mode (pywebview window); default is server mode + auto-open browser")
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    parser.add_argument("--wait-pid", type=int, default=None,
                        help="wait for this process to exit before binding the port "
                             "(elevated-restart handshake, internal)")
    args = parser.parse_args()

    if args.wait_pid is not None:
        from moslab.core.elevate import wait_pid_exit
        if not wait_pid_exit(args.wait_pid, timeout_s=20):
            print("WARNING: the previous instance is still running; the port may double-bind.")
        bootlog.mark("Elevated handoff wait")

    settings = appsettings.load()
    port = args.port if args.port is not None else int(settings["port"])
    color = bool(settings["color_terminal"])

    if args.gui:
        try:
            from moslab.clientapp import main as client_main
        except ImportError:
            print("pywebview is not installed; falling back to server mode. "
                  "Install the client dependency: .venv\\Scripts\\pip.exe install pywebview")
        else:
            client_main(port=port)
            return

    open_browser = (not args.no_browser) and bool(settings["open_browser"])
    run_server(args.host, port, color, open_browser)


if __name__ == "__main__":
    main()
