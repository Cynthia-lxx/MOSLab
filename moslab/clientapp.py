r"""MOSLab embedded browser client (pywebview + EdgeChromium/WebView2).

B/S shell: this file starts a uvicorn server thread inside the GUI process, then opens
the project pages in an embedded WebView2 — to the user it is just a desktop client.
High DPI is guaranteed by process-level DPI awareness + WebView2 scaling.

Hot apply on the settings page:
  - server port change   -> restart the server thread within this process (on a taken
                            port, keep the old port and report the error)
  - console on/off       -> relaunch self with python.exe / pythonw.exe, then exit
  - colored terminal     -> persisted to disk; process-level parameter (next launch)

Usage: .venv\Scripts\python.exe main.py --gui     (embedded window client)
       .venv\Scripts\python.exe main.py          (default: pure server + auto-open browser)
"""

from __future__ import annotations

import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

# Packaged (PyInstaller EXE / fspack dist): ROOT is the exe/dist directory (data and
# relaunch land next to it); dev mode: project root
from moslab.core.apppaths import base_dir, is_frozen

ROOT = base_dir()
ICON = Path(__file__).resolve().parent / "resources" / "app.ico"

# Heavy dependencies (uvicorn / moslab.api) are not imported at module top level: in GUI
# mode they are only used inside the background startup thread (see ServerRunner.start);
# a top-level import would add seconds to the "command -> first window" latency.

from moslab.core import appsettings
from moslab.core import bootlog

_IS_FROZEN = is_frozen()


# ---- High DPI: process-level Per-Monitor DPI Aware (must run before any window is created) ----
def _enable_high_dpi() -> None:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)   # PER_MONITOR_DPI_AWARE
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _console_attached() -> bool:
    try:
        return ctypes.windll.kernel32.GetConsoleWindow() != 0
    except Exception:
        return True


def _set_console(show: bool) -> None:
    """Console on/off for the frozen (EXE) build: AllocConsole / FreeConsole, no restart.

    The EXE itself is a windowed build (no console by default); "console on" allocates a
    console on the spot (UTF-8 code page + VT escape sequences for colored logs), and
    "console off" redirects the standard streams to os.devnull before freeing the console.
    """
    if not _IS_FROZEN:
        return   # dev mode goes through _relaunch (python.exe / pythonw.exe)
    k32 = ctypes.windll.kernel32
    if show:
        if _console_attached() or not k32.AllocConsole():
            return
        k32.SetConsoleOutputCP(65001)   # UTF-8 output
        k32.SetConsoleCP(65001)
        try:
            h = k32.GetStdHandle(-11)
            mode = ctypes.c_uint32()
            if k32.GetConsoleMode(h, ctypes.byref(mode)):
                k32.SetConsoleMode(h, mode.value | 0x0004)   # ENABLE_VIRTUAL_TERMINAL_PROCESSING
        except Exception:
            pass
        try:
            sys.stdout = open("CONOUT$", "w", encoding="utf-8", errors="replace", buffering=1)
            sys.stderr = sys.stdout
            sys.stdin = open("CONIN$", "r", encoding="utf-8", errors="replace")
        except OSError:
            pass
    else:
        if not _console_attached():
            return
        try:
            null = open(os.devnull, "w", encoding="utf-8", buffering=1)
            sys.stdout = sys.stderr = null
        except OSError:
            pass
        k32.FreeConsole()


def _port_is_moslab(port: int) -> bool:
    """Check whether the port already serves MOSLab (avoid starting a duplicate server)."""
    try:
        import urllib.request

        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/system/info", timeout=1.5
        ) as r:
            return r.status == 200 and b"moslab" in r.read().lower()
    except Exception:
        return False


def _port_has_app_api(port: int) -> bool:
    """Whether the existing MOSLab instance is a new version (has the settings API)."""
    try:
        import urllib.request

        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/app/settings", timeout=1.5
        ) as r:
            return r.status == 200
    except Exception:
        return False


class ServerRunner:
    """Restartable uvicorn server thread (port switch within the same process)."""

    def __init__(self, port: int, color_terminal: bool) -> None:
        self._port = port
        self._color = color_terminal
        self._server: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None
        os.environ["MOSLAB_PORT"] = str(port)

    @property
    def port(self) -> int:
        return self._port

    def start(self) -> None:
        import uvicorn

        from moslab.api import create_app
        from moslab.core.loghub import build_log_config

        cfg = uvicorn.Config(
            create_app(), host="127.0.0.1", port=self._port,
            log_level="info", use_colors=self._color and _console_attached(),
            log_config=build_log_config(),
        )
        self._server = uvicorn.Server(cfg)
        self._thread = threading.Thread(target=self._server.run, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._server = None
        self._thread = None

    def restart(self, port: int, color_terminal: bool) -> tuple[bool, str]:
        """Restart on a new port; on bind failure keep the old port and report (no silent switch)."""
        self.stop()
        old_port, old_color = self._port, self._color
        self._port, self._color = port, color_terminal
        try:
            self.start()
        except OSError as exc:
            self._port, self._color = old_port, old_color
            self.start()
            return False, f"端口 {port} 绑定失败（{exc}），服务保持旧端口 {old_port}"
        # wait until actually listening (the uvicorn thread starts asynchronously)
        deadline = time.time() + 8
        while time.time() < deadline:
            if _port_in_use(self._port):
                os.environ["MOSLAB_PORT"] = str(self._port)
                return True, f"服务已切换到端口 {self._port}"
            time.sleep(0.15)
        self.stop()
        self._port, self._color = old_port, old_color
        self.start()
        return False, f"端口 {port} 未能在超时内就绪（可能被占用），服务保持旧端口 {old_port}"


class ClientApi:
    """pywebview API exposed to the page JS (window.pywebview.api.*)."""

    def __init__(self, runner: ServerRunner) -> None:
        self._runner = runner
        self._window = None   # backfilled after main() creates the window (needed to navigate to the new source after a port switch)
        self._splash = None   # splash progress window (only in self-started server mode)

    def splashDone(self) -> dict:  # noqa: N802
        """Boot finished: destroy the splash window and show the main window (triggered by page JS or watchdog)."""
        if self._splash is not None:
            try:
                self._splash.destroy()
            except Exception:
                pass
            self._splash = None
        if self._window is not None:
            try:
                self._window.show()
            except Exception:
                pass
        return {"ok": True}

    def applySettings(self, payload_json: str) -> dict:  # noqa: N802
        try:
            payload = json.loads(payload_json)
        except json.JSONDecodeError as exc:
            return {"ok": False, "message": f"参数解析失败：{exc}"}

        old = appsettings.load()
        messages: list[str] = []

        # 1) console on/off: frozen build allocates/frees the console in place; dev mode restarts the process with pythonw / python
        console_changed = bool(payload.get("no_console")) != bool(old.get("no_console"))
        if console_changed:
            want_console = not bool(payload["no_console"])
            if _IS_FROZEN:
                _set_console(want_console)
                messages.append(f"终端已{'开启' if want_console else '关闭'}")
            else:
                threading.Timer(0.8, _relaunch, args=(bool(payload["no_console"]),)).start()
                messages.append("终端模式已切换，程序即将自动重启")

        # 2) port change -> restart the server thread in-process; color applies to the new server thread immediately
        want_port = int(payload.get("port", old["port"]))
        want_color = bool(payload.get("color_terminal", old["color_terminal"]))
        port_changed = want_port != self._runner.port
        if port_changed or want_color != self._runner._color:
            ok, msg = self._runner.restart(want_port, want_color)
            messages.append(msg)
            if not ok:
                return {"ok": False, "message": "；".join(messages)}
            if port_changed and self._window is not None:
                # The server has moved to the new port while the WebView still points at the
                # old-port origin (all requests are relative paths); without navigating there
                # the page loses its backend entirely. After load_url the page reloads fully,
                # so the applySettings return value never reaches JS — expected.
                try:
                    self._window.load_url(f"http://127.0.0.1:{self._runner.port}/")
                except Exception as exc:
                    return {"ok": False,
                            "message": f"服务已迁到端口 {self._runner.port}，但窗口导航失败（{exc}）；"
                                       f"请手动访问 http://127.0.0.1:{self._runner.port}/"}
        elif _IS_FROZEN and console_changed:
            # console on/off changed the use_colors precondition; silently restart the server thread to refresh
            self._runner.restart(self._runner.port, want_color)

        return {"ok": True, "message": "；".join(messages) or "已应用", "port": self._runner.port}


def _relaunch(no_console: bool) -> None:
    """Relaunch the client with python.exe / pythonw.exe, then exit the current process."""
    if _IS_FROZEN:
        target = [sys.executable]
    else:
        exe = Path(sys.executable)
        name = "pythonw.exe" if no_console else "python.exe"
        target = [str(exe.with_name(name)), str(ROOT / "main.py"), "--gui"]
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(target, cwd=str(ROOT), creationflags=flags, close_fds=True)
    os._exit(0)


def _set_window_icon(form) -> None:
    """Explicit WM_SETICON with the brand icon.

    WinForms registers Form.Icon on the window *class* only, leaving the
    window icon (WM_GETICON) empty, so the title bar and Alt-Tab fall back
    to a generic glyph. Push big+small HICONs so Alt-Tab shows the brand
    artwork. The Win11 taskbar button ignores all of this — it resolves its
    icon from the process exe's embedded resources (see
    scripts/make_dev_launcher.py). LoadImageW picks the DPI-fitting size
    straight from the multi-size ICO."""
    user32 = ctypes.windll.user32
    WM_SETICON, IMAGE_ICON, LR_LOADFROMFILE = 0x80, 1, 0x10
    hwnd = int(form.Handle.ToInt64())
    for wparam, metric in ((1, 49), (0, 50)):   # ICON_BIG=SM_CXICON, ICON_SMALL=SM_CXSMICON
        size = user32.GetSystemMetrics(metric)
        hicon = user32.LoadImageW(None, str(ICON), IMAGE_ICON, size, size, LR_LOADFROMFILE)
        if hicon:
            user32.SendMessageW(hwnd, WM_SETICON, wparam, hicon)


def _hide_titlebar_icon(window) -> None:
    """Hide the title bar icon and push the brand icon on the UI thread after
    the window is shown."""
    window.events.shown.wait(10)
    form = window.native
    if form is None:
        return

    def _apply() -> None:
        try:
            form.ShowIcon = False
        except Exception:
            pass
        try:
            _set_window_icon(form)
        except Exception:
            pass

    try:
        from System import Func, Type

        if form.InvokeRequired:
            form.Invoke(Func[Type](_apply))
        else:
            _apply()
    except Exception:
        _apply()


def _splash_watchdog(api: ClientApi, timeout_s: float = 25.0) -> None:
    """Fallback: even if the splash driver thread hangs, the main window must appear — never stay black forever."""
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        if api._splash is None:   # already finalized by splashDone
            return
        time.sleep(0.5)
    api.splashDone()


def _push_boot_snapshots(api: ClientApi) -> None:
    """Push bootlog snapshots to the splash every ~120ms while it exists.

    Runs on its own thread: the server import blocks the driver thread for
    seconds, and bootlog marks fire inside that import — pushing concurrently
    is what makes phases appear as they complete instead of in one lump.
    """
    last_json = None
    while api._splash is not None:
        snap = bootlog.snapshot()
        data = json.dumps(snap, ensure_ascii=False)
        if data != last_json:
            last_json = data
            try:
                api._splash.evaluate_js("window.__bootUpdate(" + data + ")")
            except Exception:
                pass   # webview loop busy / window destroyed: the next tick catches up
        time.sleep(0.12)


def _boot_drive_splash(api: ClientApi, runner: ServerRunner, url: str) -> None:
    """Start the server in the background, streaming bootlog marks to the splash
    as they complete; switch to the main window once ready.

    No network requests at all (CORS limitation, see the _SPLASH_HTML comment): snapshots
    come from in-process bootlog.snapshot() and are injected into the splash page via
    evaluate_js by the _push_boot_snapshots thread.
    """
    splash = api._splash
    if splash is not None:
        splash.events.loaded.wait(15)   # evaluate_js only works after the GUI loop runs and the splash page has loaded
    threading.Thread(target=_push_boot_snapshots, args=(api,), daemon=True).start()
    try:
        runner.start()
        deadline = time.time() + 10
        while time.time() < deadline and not _port_in_use(runner.port):
            time.sleep(0.1)
        bootlog.mark("Server thread ready")
        os.environ["MOSLAB_PORT"] = str(runner.port)
        # the uvicorn startup event stamps the final mark; give the splash a beat
        # at 100% before the main window takes over
        deadline = time.time() + 5
        while time.time() < deadline and not bootlog.snapshot()["done"]:
            time.sleep(0.1)
        time.sleep(0.4)
        try:
            api._window.load_url(url)   # navigate the main window only after the server is ready (loading earlier would fail)
        except Exception:
            pass
        # show the main window only once the app page has actually taken over,
        # so the first thing the user sees is the app (never a transient error page)
        deadline = time.time() + 8
        while time.time() < deadline:
            try:
                cur = api._window.get_current_url() or ""
                if cur.startswith(url.rstrip("/")):
                    break
            except Exception:
                break   # GUI loop gone (window closed): fall through to splashDone
            time.sleep(0.05)
    except Exception as exc:
        if splash is not None:
            try:
                splash.evaluate_js("window.__bootFail(" + json.dumps(str(exc), ensure_ascii=False) + ")")
            except Exception:
                pass
        time.sleep(3)
    api.splashDone()


# Self-contained boot splash (GUI self-started server mode): fully inline page, zero
# network requests — a pywebview html= page is a null origin, so fetch /api/boot is
# blocked by CORS (the request reaches the server but JS cannot read the response; in
# practice the UI stays stuck waiting forever). Progress is pushed via evaluate_js by
# the background startup thread polling in-process bootlog.snapshot():
# __bootUpdate(snap) renders phases and progress, __bootFail(msg) reports errors.
_SPLASH_HTML = r"""<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 14px; background: #141414; color: #ddd; user-select: none;
    font-family: "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .mark {
    display: grid; place-items: center; width: 34px; height: 34px;
    border-radius: 8px; color: #141414;
    background: #66ccff;
  }
  .mark svg { width: 19px; height: 19px; }
  .name { font-size: 19px; font-weight: 700; letter-spacing: 0.04em; }
  .bar { width: 280px; height: 4px; border-radius: 2px; background: #2a2a2a; overflow: hidden; }
  .fill { width: 0; height: 100%; border-radius: 2px; background: #66ccff; transition: width 150ms ease-out; }
  .meta { width: 280px; display: flex; justify-content: space-between; font-size: 12.5px; color: #888; }
  .items { width: 280px; height: 108px; display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: #777;
           font-family: "Cascadia Code", Consolas, "Microsoft YaHei", monospace; }
  .row { display: flex; justify-content: space-between; }
  .ms { color: #66ccff; opacity: 0.75; }
</style></head>
<body>
  <div class="brand"><span class="mark"><svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4l-8 4l8 4l8 -4l-8 -4"/><path d="M4 12l8 4l8 -4"/><path d="M4 16l8 4l8 -4"/></g></svg></span><span class="name">MOSLab</span></div>
  <div class="bar"><div class="fill" id="fill"></div></div>
  <div class="meta"><span id="st">…</span><span id="tm">0.000s</span></div>
  <div class="items" id="items"></div>
<script>
  const zh = (navigator.language || "").toLowerCase().startsWith("zh");
  const T = zh ? { wait: "正在启动服务…", done: "启动完成", fail: "启动出错，{m}" }
               : { wait: "Starting server…", done: "Ready", fail: "Startup failed, {m}" };
  const t0 = performance.now();
  const fill = document.getElementById("fill");
  const st = document.getElementById("st");
  const tm = document.getElementById("tm");
  const items = document.getElementById("items");
  st.textContent = T.wait;
  setInterval(() => { tm.textContent = ((performance.now() - t0) / 1000).toFixed(3) + "s"; }, 50);
  window.__bootUpdate = (snap) => {
    const phases = snap.phases || [];
    const exp = snap.expected || 8;   // backend-declared total; old backends fall back to the old estimate
    items.replaceChildren(...phases.slice(-7).map((p) => {
      const row = document.createElement("div"); row.className = "row";
      const n = document.createElement("span"); n.textContent = p.name;
      const m = document.createElement("span"); m.className = "ms";
      m.textContent = p.ms != null ? Math.round(p.ms) + "ms" : "";
      row.append(n, m); return row;
    }));
    fill.style.width = ((snap.done ? 1 : Math.min(0.97, phases.length / exp)) * 100) + "%";
    st.textContent = snap.done ? T.done : `${T.wait} · ${phases.length}/${exp}`;
  };
  window.__bootFail = (msg) => { st.textContent = T.fail.replace("{m}", String(msg).slice(0, 120)); };
</script>
</body></html>
"""


def main(port: int | None = None) -> None:
    """Client entry point; port is for the CLI --port override (this run only, not written back to the settings file)."""
    import webview

    bootlog.mark("Client dependency imports")
    _enable_high_dpi()
    os.environ["MOSLAB_CLIENT"] = "1"   # the settings page uses this to show the run mode "embedded client"
    settings = appsettings.load()
    port = int(port) if port is not None else int(settings["port"])

    # EXE (windowed build) allocates a console on the spot per settings
    if _IS_FROZEN:
        _set_console(not bool(settings["no_console"]))

    icon = str(ICON) if ICON.is_file() else None
    runner = ServerRunner(port, bool(settings["color_terminal"]))
    attached = False
    if _port_in_use(port):
        if _port_is_moslab(port):
            if not _port_has_app_api(port):
                # The existing instance is an old version: attaching would only show old
                # pages and 404s; explicitly prompt to restart it first
                webview.create_window(
                    "MOSLab — 旧版本正在运行",
                    html=f"<body style='background:#141414;color:#ddd;font-family:sans-serif;"
                         f"padding:40px'><h2>端口 {port} 上运行的是旧版本 MOSLab</h2>"
                         f"<p>它没有设置等新接口。请先关闭旧实例（其终端 Ctrl+C），"
                         f"再启动客户端；或直接重启旧实例的终端进程。</p></body>",
                    width=560, height=300,
                )
                webview.start(gui="edgechromium", icon=icon)
                return
            attached = True   # a new-version MOSLab is already running: attach directly, do not start a duplicate server
        else:
            webview.create_window(
                "MOSLab — 端口被占用",
                html=f"<body style='background:#141414;color:#ddd;font-family:sans-serif;"
                     f"padding:40px'><h2>端口 {port} 已被其他程序占用</h2>"
                     f"<p>请在设置页更换端口，或排查占用该端口的进程。</p></body>",
                width=520, height=280,
            )
            webview.start(gui="edgechromium", icon=icon)
            return
    # Server startup (when not attached) happens in the background thread
    # _boot_drive_splash; keep this path free of heavy work so the first
    # window appears as soon as possible.

    url = f"http://127.0.0.1:{runner.port}/"
    api = ClientApi(runner)

    if attached:
        window = webview.create_window(
            "MOSLab", url,
            js_api=api,
            width=1360, height=860, min_size=(980, 640),
            background_color="#141414",
        )
    else:
        # Create the window and start the GUI loop first: only lightweight imports sit
        # between the command and the first window. Server startup runs in a background
        # thread (heavy dependencies moved there too); bootlog snapshots are pushed to
        # the splash via evaluate_js by _boot_drive_splash, which switches to the main
        # window when done.
        # No x/y here: pywebview scales initial_x/y by the monitor DPI factor
        # (physical pixels would be doubled, throwing the window off-screen);
        # omitted coordinates make the WinForms backend use CenterScreen.
        api._splash = webview.create_window(
            "MOSLab", html=_SPLASH_HTML,
            js_api=api,
            width=430, height=320, resizable=False, frameless=True, on_top=True,
            background_color="#141414",
        )
        # main window pre-created hidden with a dark blank page; the driver thread
        # navigates to the real URL once the server is ready. html= (NavigateToString)
        # instead of a data: url — pywebview classifies data: as a local URL and
        # rewrites it onto its internal HTTP server, whose 404 error page (white,
        # black text) would flash when the window is shown before the real page loads.
        window = webview.create_window(
            "MOSLab",
            html="<!DOCTYPE html><html><body style=\"background:#141414\"></body></html>",
            js_api=api,
            width=1360, height=860, min_size=(980, 640),
            background_color="#141414",
            hidden=True,
        )
        threading.Thread(target=_boot_drive_splash, args=(api, runner, url), daemon=True).start()
        threading.Thread(target=_splash_watchdog, args=(api,), daemon=True).start()

    api._window = window   # the window needs to navigate to the new source on hot port migration
    webview.start(_hide_titlebar_icon, window, gui="edgechromium", icon=icon)
    # window closed: in attach mode leave the other server untouched; in self-start mode exit with the daemon threads
    if not attached and runner._server is not None:
        runner.stop()


if __name__ == "__main__":
    main()
