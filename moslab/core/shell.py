"""Shell 会话与 shell 探测（pywinpty 伪终端封装）。

两级探测，按算力消耗分层：
  快层 detect_shells()：只做已知安装位置的文件存在性检查（毫秒级），随 /shells 自动调用；
  深层 scan_shells()：遍历 PATH 目录 + 常见包管理器目录找各类 shell（秒级），
  只由 POST /api/shell/scan 手动触发，结果持久化到 data/shell_scan.json。
自定义 shell 存 data/shell_custom.json，与探测结果合并进注册表。

背景：曾按 Microsoft Terminal 仓库 MiniTerm 样例（Refs/terminal-main，MIT）用
ctypes 手搓 ConPTY——在本机出现「子进程输出绕过 PTY 写进父进程 stdio」的现象，
遂改用 pywinpty（VS Code/Jupyter 的同款后端），行为完整。
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

from winpty import PtyProcess

from moslab.core.apppaths import base_dir
from moslab.core.errors import MoslabError

# ---------------------------------------------------------------- 候选注册表

_ENV_PF = os.environ.get("ProgramFiles", r"C:\Program Files")
_ENV_PF86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
_ENV_ROOT = os.environ.get("SystemRoot", r"C:\Windows")
_ENV_HOME = os.environ.get("USERPROFILE", "")

# id → 候选：paths 按优先级列出常见安装位置；args 启动参数；probe 可选的额外可用性检查
_KNOWN_CANDIDATES: dict[str, dict] = {
    "powershell": {"name": "PowerShell",
                   "paths": [rf"{_ENV_ROOT}\System32\WindowsPowerShell\v1.0\powershell.exe"],
                   "args": ["-NoLogo"]},
    "cmd": {"name": "cmd", "paths": [rf"{_ENV_ROOT}\System32\cmd.exe"], "args": []},
    "pwsh": {"name": "PowerShell 7",
             "paths": [rf"{_ENV_PF}\PowerShell\7\pwsh.exe",
                       rf"{_ENV_PF}\PowerShell\7-preview\pwsh.exe",
                       rf"{_ENV_HOME}\scoop\apps\pwsh\current\pwsh.exe"],
             "args": ["-NoLogo"]},
    "gitbash": {"name": "Git Bash",
                "paths": [rf"{_ENV_PF}\Git\bin\bash.exe",
                          rf"{_ENV_PF86}\Git\bin\bash.exe",
                          rf"{_ENV_HOME}\scoop\apps\git\current\bin\bash.exe"],
                "args": ["-i", "-l"]},
    "cygwin": {"name": "Cygwin",
               "paths": [r"C:\cygwin64\bin\bash.exe", r"C:\cygwin\bin\bash.exe"],
               "args": ["-i", "-l"]},
    "msys2": {"name": "MSYS2", "paths": [r"C:\msys64\usr\bin\bash.exe"], "args": ["-i", "-l"]},
    "nu": {"name": "Nushell",
           "paths": [rf"{_ENV_PF}\nu\bin\nu.exe",
                     rf"{_ENV_HOME}\scoop\apps\nu\current\nu.exe"],
           "args": []},
    "busybox": {"name": "BusyBox (ash)",
                "paths": [rf"{_ENV_PF}\Git\usr\bin\busybox.exe", rf"{_ENV_PF}\BusyBox\busybox.exe"],
                "args": ["ash"]},
}

# 深层扫描在 PATH 目录里找的 exe 名 → 注册表条目（找不到 id 的用 exe 名当 id）
_SCAN_EXES: dict[str, dict] = {
    "nu.exe": {"name": "Nushell", "args": []},
    "fish.exe": {"name": "fish", "args": []},
    "elvish.exe": {"name": "Elvish", "args": []},
    "xonsh.exe": {"name": "xonsh", "args": []},
    "busybox.exe": {"name": "BusyBox", "args": ["ash"]},
    "bash.exe": {"name": "bash", "args": ["-i", "-l"]},
    "pwsh.exe": {"name": "PowerShell 7", "args": ["-NoLogo"]},
}

_SCAN_CACHE = base_dir() / "data" / "shell_scan.json"
_CUSTOM_FILE = base_dir() / "data" / "shell_custom.json"

_registry_lock = threading.Lock()
_registry: dict[str, dict] = {}   # id → {name, path, args, source}


def _load_custom() -> dict[str, dict]:
    if not _CUSTOM_FILE.is_file():
        return {}
    try:
        data = json.loads(_CUSTOM_FILE.read_text("utf-8-sig"))
        return {d["id"]: d for d in data if isinstance(d, dict) and d.get("id") and d.get("path")}
    except Exception:
        return {}


def _load_scan_cache() -> dict[str, dict]:
    if not _SCAN_CACHE.is_file():
        return {}
    try:
        data = json.loads(_SCAN_CACHE.read_text("utf-8-sig"))
        return {d["id"]: d for d in data.get("items", []) if isinstance(d, dict) and d.get("path")}
    except Exception:
        return {}


def _rebuild_registry() -> None:
    """合并 注册表 = 已知位置快检 + 扫描缓存 + 用户自定义。"""
    with _registry_lock:
        _registry.clear()
        for sid, cand in _KNOWN_CANDIDATES.items():
            for path in cand["paths"]:
                if Path(path).is_file():
                    _registry[sid] = {"name": cand["name"], "path": path,
                                      "args": cand["args"], "source": "known"}
                    break
        wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
        # WSL 只看缓存：快层绝不同步拉起 wsl.exe（未装发行版的机器上它可能
        # 尝试启动 WSL 服务而阻塞数秒）。无缓存时由 detect_shells 触发后台
        # 现查，结果对下一次调用可见。
        cached = _wsl_cache
        if wsl_exe.is_file() and cached is not None \
                and time.monotonic() - cached[0] < 300 and cached[1]:
            _registry.setdefault("wsl", {"name": "WSL", "path": str(wsl_exe), "args": [],
                                         "source": "known"})
        for sid, item in {**_load_scan_cache(), **_load_custom()}.items():
            if sid not in _registry and Path(item["path"]).is_file():
                _registry[sid] = {**item, "source": item.get("source", "custom" if sid in _load_custom() else "scanned")}


# ---------------------------------------------------------------- 快层探测

def detect_shells() -> list[dict]:
    """快层：已知安装位置 + 缓存的扫描/自定义结果（毫秒级，随 /shells 自动调用）。"""
    _rebuild_registry()
    _wsl_bg_refresh_if_stale()   # 非阻塞：后台线程现查 WSL，结果下次调用可见
    with _registry_lock:
        items = [{"id": sid, **meta} for sid, meta in sorted(_registry.items())]
    return items


def shell_argv(sid: str) -> list[str] | None:
    """由 shell id 取启动参数列表；未知 id 返回 None。"""
    _rebuild_registry()
    with _registry_lock:
        meta = _registry.get(sid)
    return [meta["path"], *meta["args"]] if meta else None


# ---------------------------------------------------------------- 深层扫描

_wsl_cache: tuple[float, bool] | None = None   # (monotonic_ts, usable)
_wsl_bg_lock = threading.Lock()
_wsl_bg_running = False


def _wsl_bg_refresh_if_stale() -> None:
    """缓存缺失/过期时后台线程现查 WSL——快层调用方永不等待 wsl.exe。"""
    global _wsl_bg_running
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if not wsl_exe.is_file():
        return
    if _wsl_cache is not None and time.monotonic() - _wsl_cache[0] < 300:
        return
    with _wsl_bg_lock:
        if _wsl_bg_running:
            return
        _wsl_bg_running = True

    def _run() -> None:
        global _wsl_bg_running
        try:
            _wsl_usable(force=True)
            _rebuild_registry()   # 缓存已更新，wsl 条目对后续调用可见
        finally:
            _wsl_bg_running = False

    threading.Thread(target=_run, daemon=True, name="wsl-probe").start()


def _wsl_usable(force: bool = False) -> bool:
    """wsl.exe 存在且已装发行版（结果缓存 5 分钟，快层走缓存；深扫传 force=True 现查）。

    wsl.exe 输出为 UTF-16LE。wsl.exe 在未装发行版的机器上可能尝试启动
    WSL 服务而阻塞数秒——快层绝不能每次都同步拉起它。
    """
    global _wsl_cache
    import subprocess

    now = time.monotonic()
    if not force and _wsl_cache is not None and now - _wsl_cache[0] < 300:
        return _wsl_cache[1]

    ok = False
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if wsl_exe.is_file():
        try:
            out = subprocess.run([str(wsl_exe), "--list", "--quiet"],
                                 capture_output=True, timeout=5).stdout
            text = out.decode("utf-16-le", errors="replace") if out.startswith(b"\xff\xfe") \
                else out.decode("utf-8", errors="replace")
            names = [x.strip() for x in text.replace("\x00", "").splitlines() if x.strip()]
            ok = bool(names) and not any("未安装" in n or "not installed" in n.lower() for n in names)
        except Exception:
            ok = False
    _wsl_cache = (now, ok)
    return ok


def scan_shells() -> dict:
    """深层扫描：遍历 PATH 目录找各类 shell（秒级，仅手动触发）。

    结果与已知位置合并去重后持久化到 data/shell_scan.json。
    """
    import subprocess

    found: dict[str, dict] = {}
    seen_dirs: set[str] = set()
    for raw in os.environ.get("PATH", "").split(os.pathsep):
        d = raw.strip('" ')
        if not d or d.lower() in seen_dirs:
            continue
        seen_dirs.add(d.lower())
        try:
            with os.scandir(d) as it:
                names = {e.name.lower(): e.path for e in it if e.is_file()}
        except OSError:
            continue
        for exe, cand in _SCAN_EXES.items():
            p = names.get(exe)
            if not p:
                continue
            sid = Path(exe).stem
            if sid == "bash" and ("git" in p.lower() or "msys" in p.lower() or "cygwin" in p.lower()):
                continue   # Git Bash / MSYS2 / Cygwin 走已知候选
            if sid == "pwsh":
                sid = "pwsh"
            if sid in _KNOWN_CANDIDATES:
                continue   # 已知候选走快层
            if sid not in found:
                found[sid] = {"id": sid, "name": cand["name"], "path": p,
                              "args": cand["args"], "source": "scanned"}

    # WSL 深扫：真实拉起 wsl.exe --list 确认发行版
    wsl_exe = Path(_ENV_ROOT) / "System32" / "wsl.exe"
    if wsl_exe.is_file() and "wsl" not in found:
        try:
            if _wsl_usable(force=True):   # 现查一次即可（force 已含真实拉起）
                found["wsl"] = {"id": "wsl", "name": "WSL", "path": str(wsl_exe),
                                "args": [], "source": "scanned"}
        except Exception:
            pass

    # 合并缓存（本次新发现优先，保留旧条目）
    cached = _load_scan_cache()
    merged = {**cached, **found}
    _SCAN_CACHE.parent.mkdir(parents=True, exist_ok=True)
    _SCAN_CACHE.write_text(json.dumps(
        {"ts": time.time(), "items": list(merged.values())}, ensure_ascii=False, indent=2), "utf-8")

    _rebuild_registry()
    with _registry_lock:
        items = [{"id": sid, **meta} for sid, meta in sorted(_registry.items())]
    return {"scanned_new": len(found), "total": len(items), "items": items}


# ---------------------------------------------------------------- 会话

DEFAULT_SHELL_ARGV = ["powershell.exe", "-NoLogo"]

# 调试日志：环境变量 MOSLAB_SHELL_DEBUG=1 时逐步记录会话生命周期到 data/shell_debug.log
# （最高级别逐步追踪：spawn 参数 / pid / 读循环逐次 / write / resize / 退出，全部带时间戳）
_DEBUG = os.environ.get("MOSLAB_SHELL_DEBUG", "") == "1"
_DEBUG_LOG = base_dir() / "data" / "shell_debug.log"


def _dbg(msg: str) -> None:
    if not _DEBUG:
        return
    try:
        _DEBUG_LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(_DEBUG_LOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} +{time.monotonic()%1000:07.3f} {msg}\n")
    except Exception:
        pass


class ShellSession:
    """一个交互式 shell 会话（伪终端，经 pywinpty）。

    读循环运行在后台线程。pywinpty 以 PYWINPTY_BLOCK=0（非阻塞模式）实例化：
    原生阻塞读（默认）在 conpty 后端输出管道异常时会永久挂死且无任何观测点，
    非阻塞模式空数据返回 ''，真 EOF 走 EOFError——可观测、可恢复。
    MOSLAB_SHELL_BACKEND=1 可切换老 winpty 后端（0=conpty，默认）做 A/B。
    """

    def __init__(self, argv: list[str] = None, cols: int = 100, rows: int = 30,
                 on_output=None, cwd: str | None = None) -> None:
        self.argv = argv or DEFAULT_SHELL_ARGV
        self.on_output = on_output or (lambda data: None)
        self._lock = threading.Lock()
        self._closed = False
        self.exited = False
        self.exitstatus: int | None = None
        self._first_output: float | None = None
        self._t0 = time.monotonic()

        _dbg(f"spawn begin argv={self.argv} cwd={cwd!r} dims=({rows},{cols})")
        os.environ["PYWINPTY_BLOCK"] = "0"
        backend = int(os.environ.get("MOSLAB_SHELL_BACKEND", "0") or 0)
        try:
            self._pty = PtyProcess.spawn(self.argv, dimensions=(rows, cols), cwd=cwd,
                                         backend=backend)
        except Exception as exc:
            _dbg(f"spawn FAILED {exc!r}")
            raise MoslabError("shell_spawn_failed", f"shell 启动失败：{exc}") from exc
        self.pid = self._pty.pid
        _dbg(f"spawn ok pid={self.pid} backend={backend} "
             f"setup={time.monotonic()-self._t0:.3f}s")

        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        idle_spins = 0
        while True:
            try:
                data = self._pty.read(4096)
            except EOFError:
                _dbg(f"pid={self.pid} read EOF after {time.monotonic()-self._t0:.3f}s")
                break
            except Exception as exc:
                _dbg(f"pid={self.pid} read error {exc!r} after {time.monotonic()-self._t0:.3f}s")
                break
            if "0011Ignore" in data:
                # 非阻塞模式下 pywinpty 内部线程的空读标记与真实数据合并时剥离
                data = data.replace("0011Ignore", "")
            if not data:
                idle_spins += 1
                if idle_spins % 250 == 0:   # 每 ~5s 一次心跳，避免刷屏
                    _dbg(f"pid={self.pid} idle {time.monotonic()-self._t0:.1f}s "
                         f"alive={self._pty.isalive()}")
                time.sleep(0.02)
                continue
            idle_spins = 0
            if self._first_output is None:
                self._first_output = time.monotonic()
                _dbg(f"pid={self.pid} FIRST OUTPUT at "
                     f"{self._first_output-self._t0:.3f}s ({len(data)} bytes)")
            try:
                self.on_output(data)
            except Exception as exc:
                _dbg(f"pid={self.pid} on_output error {exc!r}")
        self.exited = True
        try:
            self.exitstatus = self._pty.exitstatus
        except Exception:
            self.exitstatus = None
        _dbg(f"pid={self.pid} reader exited status={self.exitstatus} "
             f"total={time.monotonic()-self._t0:.3f}s")
        if not self._closed:
            self.close()

    def write(self, data: str) -> None:
        if self._closed or self.exited:
            return
        with self._lock:
            try:
                _dbg(f"pid={self.pid} write {len(data)} bytes")
                self._pty.write(data)
            except Exception as exc:
                _dbg(f"pid={self.pid} write FAILED {exc!r}")
                raise MoslabError("shell_write_failed", f"写入失败：{exc}") from exc

    def resize(self, cols: int, rows: int) -> None:
        if self._closed or self.exited:
            return
        cols = max(2, min(int(cols), 500))
        rows = max(2, min(int(rows), 200))
        with self._lock:
            try:
                _dbg(f"pid={self.pid} resize {cols}x{rows}")
                self._pty.setwinsize(rows, cols)
            except Exception as exc:
                _dbg(f"pid={self.pid} resize FAILED {exc!r}")
                raise MoslabError("shell_resize_failed", f"resize 失败：{exc}") from exc

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        _dbg(f"pid={self.pid} close alive={self._pty.isalive()}")
        try:
            if self._pty.isalive():
                self._pty.terminate(force=True)
        except Exception:
            pass
