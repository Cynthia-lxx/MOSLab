r"""MOSLab 内嵌浏览器客户端（pywebview + EdgeChromium/WebView2）。

B/S 套壳：本文件在 GUI 进程内起 uvicorn 服务线程，再以内嵌 WebView2 打开
项目页面——对用户就是一个桌面客户端。高 DPI 由进程级 DPI aware + WebView2 缩放保证。

设置页热应用：
  - 服务器端口变更   → 在本进程内重启服务线程（端口被占用则保持旧端口并回报错误）
  - 程序终端开/关    → 以 python.exe / pythonw.exe 重新拉起自身后退出当前进程
  - 终端彩色 → 落盘，进程级参数（下次启动生效）

用法： .venv\Scripts\python.exe main.py --gui     （内嵌窗口客户端）
       .venv\Scripts\python.exe main.py          （默认：纯服务器 + 自动开浏览器）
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

# 打包（PyInstaller EXE / fspack dist）：ROOT 取 exe/dist 所在目录（数据/重启都落在旁边）；
# 开发模式：项目根
from moslab.core.apppaths import base_dir, is_frozen

ROOT = base_dir()
ICON = Path(__file__).resolve().parent / "resources" / "app.ico"

# 重依赖（uvicorn / moslab.api）不在模块顶层导入：GUI 模式下它们在后台启动线程
# 里才用（见 ServerRunner.start），顶层导入会把「命令 → 首个窗口」的延迟拉长数秒。

from moslab.core import appsettings
from moslab.core import bootlog

_IS_FROZEN = is_frozen()


# ---- 高 DPI：进程级 Per-Monitor DPI Aware（必须在创建任何窗口之前） ----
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
    """冻结版（EXE）的终端开/关：AllocConsole / FreeConsole，无需重启进程。

    EXE 本体是 windowed 构建（默认无黑框）；「终端开」即现场分配一个控制台
    （UTF-8 代码页 + VT 转义序列以支持彩色日志），「终端关」把标准流引到
    os.devnull 后释放控制台。
    """
    if not _IS_FROZEN:
        return   # 开发模式走 _relaunch（python.exe / pythonw.exe）
    k32 = ctypes.windll.kernel32
    if show:
        if _console_attached() or not k32.AllocConsole():
            return
        k32.SetConsoleOutputCP(65001)   # UTF-8 输出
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
    """探测端口上是否已是 MOSLab 服务（避免重复起服务）。"""
    try:
        import urllib.request

        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/system/info", timeout=1.5
        ) as r:
            return r.status == 200 and b"moslab" in r.read().lower()
    except Exception:
        return False


def _port_has_app_api(port: int) -> bool:
    """已有 MOSLab 是否为新版本（带设置 API）。"""
    try:
        import urllib.request

        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/api/app/settings", timeout=1.5
        ) as r:
            return r.status == 200
    except Exception:
        return False


class ServerRunner:
    """可重启的 uvicorn 服务线程（同进程内换端口）。"""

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
        """换端口重启；绑定失败时保持旧端口并回报（不静默换端口）。"""
        self.stop()
        old_port, old_color = self._port, self._color
        self._port, self._color = port, color_terminal
        try:
            self.start()
        except OSError as exc:
            self._port, self._color = old_port, old_color
            self.start()
            return False, f"端口 {port} 绑定失败（{exc}），服务保持旧端口 {old_port}"
        # 等待真正监听（uvicorn 线程启动是异步的）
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
    """暴露给页面 JS 的 pywebview API（window.pywebview.api.*）。"""

    def __init__(self, runner: ServerRunner) -> None:
        self._runner = runner
        self._window = None   # main() 创建窗口后回填（换端口后需要导航到新源）
        self._splash = None   # 启动进度小窗（自起服务模式才有）

    def splashDone(self) -> dict:  # noqa: N802
        """启动完成：销毁 splash 小窗并显示主窗口（页面 JS / 看门狗均可触发）。"""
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

        # 1) 终端开/关：冻结版现场 Alloc/Free 控制台；开发模式以 pythonw / python 重启进程
        console_changed = bool(payload.get("no_console")) != bool(old.get("no_console"))
        if console_changed:
            want_console = not bool(payload["no_console"])
            if _IS_FROZEN:
                _set_console(want_console)
                messages.append(f"终端已{'开启' if want_console else '关闭'}")
            else:
                threading.Timer(0.8, _relaunch, args=(bool(payload["no_console"]),)).start()
                messages.append("终端模式已切换，程序即将自动重启")

        # 2) 端口变更 → 进程内重启服务线程；彩色立即生效到新服务线程
        want_port = int(payload.get("port", old["port"]))
        want_color = bool(payload.get("color_terminal", old["color_terminal"]))
        port_changed = want_port != self._runner.port
        if port_changed or want_color != self._runner._color:
            ok, msg = self._runner.restart(want_port, want_color)
            messages.append(msg)
            if not ok:
                return {"ok": False, "message": "；".join(messages)}
            if port_changed and self._window is not None:
                # 服务已迁到新端口，而 WebView 仍指向旧端口源（所有请求都是相对路径），
                # 不导航过去页面将彻底失去后端。load_url 之后页面整体重载，
                # applySettings 的返回值到不了 JS，属于预期。
                try:
                    self._window.load_url(f"http://127.0.0.1:{self._runner.port}/")
                except Exception as exc:
                    return {"ok": False,
                            "message": f"服务已迁到端口 {self._runner.port}，但窗口导航失败（{exc}）；"
                                       f"请手动访问 http://127.0.0.1:{self._runner.port}/"}
        elif _IS_FROZEN and console_changed:
            # 终端开/关改变了 use_colors 的前提，静默重启服务线程刷新
            self._runner.restart(self._runner.port, want_color)

        return {"ok": True, "message": "；".join(messages) or "已应用", "port": self._runner.port}


def _relaunch(no_console: bool) -> None:
    """以 python.exe / pythonw.exe 重新拉起客户端后退出当前进程。"""
    if _IS_FROZEN:
        target = [sys.executable]
    else:
        exe = Path(sys.executable)
        name = "pythonw.exe" if no_console else "python.exe"
        target = [str(exe.with_name(name)), str(ROOT / "main.py"), "--gui"]
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(target, cwd=str(ROOT), creationflags=flags, close_fds=True)
    os._exit(0)


def _hide_titlebar_icon(window) -> None:
    """窗口显示后在 UI 线程隐藏标题栏图标（任务栏图标保留 Form.Icon）。"""
    window.events.shown.wait(10)
    form = window.native
    if form is None:
        return

    def _hide() -> None:
        try:
            form.ShowIcon = False
        except Exception:
            pass

    try:
        from System import Func, Type

        if form.InvokeRequired:
            form.Invoke(Func[Type](_hide))
        else:
            _hide()
    except Exception:
        _hide()


def _splash_watchdog(api: ClientApi, timeout_s: float = 25.0) -> None:
    """兜底：splash 驱动线程卡死时也必须亮出主窗口，不允许永远黑屏。"""
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        if api._splash is None:   # 已被 splashDone 收尾
            return
        time.sleep(0.5)
    api.splashDone()


def _boot_drive_splash(api: ClientApi, runner: ServerRunner, url: str) -> None:
    """后台启动服务，并逐拍把 bootlog 快照推送到 splash；就绪后切主窗口。

    全程无网络请求（CORS 限制见 _SPLASH_HTML 注释）：快照来自进程内
    bootlog.snapshot()，经 evaluate_js 注入 splash 页渲染。
    """
    splash = api._splash
    if splash is not None:
        splash.events.loaded.wait(15)   # GUI 循环跑起、splash 页加载完才可 evaluate_js
    try:
        runner.start()
        deadline = time.time() + 10
        while time.time() < deadline and not _port_in_use(runner.port):
            time.sleep(0.1)
        bootlog.mark("服务线程就绪")
        os.environ["MOSLAB_PORT"] = str(runner.port)
        last_json = None
        while api._splash is not None:
            snap = bootlog.snapshot()
            data = json.dumps(snap, ensure_ascii=False)
            if data != last_json:
                last_json = data
                try:
                    splash.evaluate_js("window.__bootUpdate(" + data + ")")
                except Exception:
                    pass   # webview 循环未就绪/窗口销毁：下轮再试（看门狗兜底）
            if snap["done"]:
                time.sleep(0.4)   # 让 100% 与「启动完成」停一拍再切主窗
                break
            time.sleep(0.15)
        try:
            api._window.load_url(url)   # 服务就绪后才导航主窗（此前加载必然失败）
        except Exception:
            pass
    except Exception as exc:
        if splash is not None:
            try:
                splash.evaluate_js("window.__bootFail(" + json.dumps(str(exc), ensure_ascii=False) + ")")
            except Exception:
                pass
        time.sleep(3)
    api.splashDone()


# 自包含启动 splash（GUI 自起服务模式）：整页内联、零网络请求——pywebview html= 页
# 是 null origin，fetch /api/boot 会被 CORS 拦截（请求到得了服务器、JS 读不到响应，
# 实测表现为界面永远停在等待态）。进度由后台启动线程轮询进程内 bootlog.snapshot()
# 后 evaluate_js 推送：__bootUpdate(snap) 渲染阶段与进度，__bootFail(msg) 报错。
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
    border-radius: 8px; font-weight: 800; font-size: 13px; color: #141414;
    background: #66ccff;
  }
  .name { font-size: 19px; font-weight: 700; letter-spacing: 0.04em; }
  .bar { width: 280px; height: 4px; border-radius: 2px; background: #2a2a2a; overflow: hidden; }
  .fill { width: 0; height: 100%; border-radius: 2px; background: #66ccff; transition: width 150ms ease-out; }
  .meta { width: 280px; display: flex; justify-content: space-between; font-size: 12.5px; color: #888; }
  .items { width: 280px; height: 108px; display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: #777; }
  .row { display: flex; justify-content: space-between; }
  .ms { color: #66ccff; opacity: 0.75; }
</style></head>
<body>
  <div class="brand"><span class="mark">MO</span><span class="name">MOSLab</span></div>
  <div class="bar"><div class="fill" id="fill"></div></div>
  <div class="meta"><span id="st">…</span><span id="tm">0.0s</span></div>
  <div class="items" id="items"></div>
<script>
  const zh = (navigator.language || "").toLowerCase().startsWith("zh");
  const T = zh ? { wait: "正在启动服务…", done: "启动完成", fail: "启动出错：{m}" }
               : { wait: "Starting server…", done: "Ready", fail: "Startup failed: {m}" };
  const EN = {
    "入口与依赖模块导入": "Entry & dependency imports",
    "核心配置加载": "Core config load",
    "API 路由模块导入": "API route module imports",
    "应用骨架创建": "App skeleton created",
    "核心路由挂载": "Core routes mounted",
    "静态资源挂载": "Static assets mounted",
    "客户端依赖导入": "Client dependency imports",
    "服务线程就绪": "Server thread ready",
    "后端就绪": "Backend ready",
  };
  const t0 = performance.now();
  const fill = document.getElementById("fill");
  const st = document.getElementById("st");
  const tm = document.getElementById("tm");
  const items = document.getElementById("items");
  st.textContent = T.wait;
  setInterval(() => { tm.textContent = ((performance.now() - t0) / 1000).toFixed(1) + "s"; }, 100);
  window.__bootUpdate = (snap) => {
    const phases = snap.phases || [];
    items.replaceChildren(...phases.slice(-7).map((p) => {
      const row = document.createElement("div"); row.className = "row";
      const n = document.createElement("span"); n.textContent = zh ? p.name : (EN[p.name] ?? p.name);
      const m = document.createElement("span"); m.className = "ms";
      m.textContent = p.ms != null ? Math.round(p.ms) + "ms" : "";
      row.append(n, m); return row;
    }));
    fill.style.width = ((snap.done ? 1 : Math.min(0.95, phases.length / 8)) * 100) + "%";
    st.textContent = snap.done ? T.done : T.wait;
  };
  window.__bootFail = (msg) => { st.textContent = T.fail.replace("{m}", String(msg).slice(0, 120)); };
</script>
</body></html>
"""


def main(port: int | None = None) -> None:
    """客户端入口；port 用于 CLI --port 覆盖（仅本次运行，不写回设置文件）。"""
    import webview

    bootlog.mark("客户端依赖导入")
    _enable_high_dpi()
    os.environ["MOSLAB_CLIENT"] = "1"   # 设置页据此显示运行形态「内嵌客户端」
    settings = appsettings.load()
    port = int(port) if port is not None else int(settings["port"])

    # EXE（windowed 构建）按设置决定是否现场分配控制台
    if _IS_FROZEN:
        _set_console(not bool(settings["no_console"]))

    icon = str(ICON) if ICON.is_file() else None
    runner = ServerRunner(port, bool(settings["color_terminal"]))
    attached = False
    if _port_in_use(port):
        if _port_is_moslab(port):
            if not _port_has_app_api(port):
                # 已有实例是旧版本：附着过去只会看到旧页面与 404，明确提示先重启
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
            attached = True   # 已有新版本 MOSLab 在跑：直接附着，不重复起服务
        else:
            webview.create_window(
                "MOSLab — 端口被占用",
                html=f"<body style='background:#141414;color:#ddd;font-family:sans-serif;"
                     f"padding:40px'><h2>端口 {port} 已被其他程序占用</h2>"
                     f"<p>请在「设置」页更换端口，或排查占用该端口的进程。</p></body>",
                width=520, height=280,
            )
            webview.start(gui="edgechromium", icon=icon)
            return
    else:
        runner.start()
        deadline = time.time() + 10
        while time.time() < deadline and not _port_in_use(runner.port):
            time.sleep(0.1)
        bootlog.mark("服务线程就绪")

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
        # 窗口先建、GUI 循环先跑：命令到首个窗口只隔轻量导入；
        # 服务启动在后台线程（重依赖也挪进该线程），bootlog 快照由
        # _boot_drive_splash 逐拍 evaluate_js 推给 splash，完成后切主窗。
        api._splash = webview.create_window(
            "MOSLab", html=_SPLASH_HTML,
            js_api=api,
            width=430, height=320, resizable=False, frameless=True, on_top=True,
            background_color="#141414",
        )
        # 主窗暂以暗色空页隐藏预建；服务就绪后由驱动线程导航到真实地址
        window = webview.create_window(
            "MOSLab", "data:text/html,<body style='background:#141414'></body>",
            js_api=api,
            width=1360, height=860, min_size=(980, 640),
            background_color="#141414",
            hidden=True,
        )
        threading.Thread(target=_boot_drive_splash, args=(api, runner, url), daemon=True).start()
        threading.Thread(target=_splash_watchdog, args=(api,), daemon=True).start()

    api._window = window   # 换端口热迁移时窗口需要导航到新源
    webview.start(_hide_titlebar_icon, window, gui="edgechromium", icon=icon)
    # 窗口关闭：附着模式不动别人的服务；自起模式随 daemon 线程退出
    if not attached and runner._server is not None:
        runner.stop()


if __name__ == "__main__":
    main()
