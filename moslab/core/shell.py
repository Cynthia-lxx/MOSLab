"""Shell 会话：pywinpty 伪终端封装。

背景：曾按 Microsoft Terminal 仓库 MiniTerm 样例（Refs/terminal-main，MIT）用
ctypes 手搓 ConPTY——在本机出现「子进程输出绕过 PTY 写进父进程 stdio」的现象
（输入可达、输出只有 16 字节 init），A/B 对照 value/ref 两种 lpValue 均复现，
遂改用 pywinpty（VS Code/Jupyter 的同款后端），行为完整。

会话生命周期：spawn → 后台读线程回调 on_output → write/resize → close。
多会话：每个 ShellSession 独立，前端标签条逐一持有。
"""

from __future__ import annotations

import os
import threading
from pathlib import Path

from winpty import PtyProcess

from moslab.core.errors import MoslabError


_wsl_cache: dict = {"ok": None, "ts": 0.0}


def _wsl_usable() -> bool:
    """wsl.exe 存在且已装发行版（结果缓存 5 分钟，避免每次 /shells 都拉起 wsl.exe）。"""
    import subprocess
    import time as _time

    now = _time.monotonic()
    if _wsl_cache["ts"] and now - _wsl_cache["ts"] < 300:
        return bool(_wsl_cache["ok"])
    ok = False
    wsl_exe = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "wsl.exe"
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
    _wsl_cache.update(ok=ok, ts=now)
    return ok


def detect_shells() -> list[dict]:
    """探测本机可用的 shell（PowerShell / cmd / pwsh 7+ / Git Bash / WSL）。"""
    root = os.environ.get("SystemRoot", r"C:\Windows")
    shells = [
        {"id": "powershell", "name": "PowerShell",
         "path": rf"{root}\System32\WindowsPowerShell\v1.0\powershell.exe", "args": ["-NoLogo"]},
        {"id": "cmd", "name": "cmd", "path": rf"{root}\System32\cmd.exe", "args": []},
        {"id": "pwsh", "name": "PowerShell 7", "path": r"C:\Program Files\PowerShell\7\pwsh.exe",
         "args": ["-NoLogo"]},
        {"id": "gitbash", "name": "Git Bash", "path": r"C:\Program Files\Git\bin\bash.exe",
         "args": ["-i", "-l"]},
    ]
    if _wsl_usable():
        shells.append({"id": "wsl", "name": "WSL", "path": rf"{root}\System32\wsl.exe", "args": []})
    return [s for s in shells if Path(s["path"]).is_file()]


def shell_argv(sid: str) -> list[str] | None:
    """由 shell id 取启动参数列表；未知 id 返回 None。"""
    for s in detect_shells():
        if s["id"] == sid:
            return [s["path"], *s["args"]]
    return None


DEFAULT_SHELL_ARGV = ["powershell.exe", "-NoLogo"]


class ShellSession:
    """一个交互式 shell 会话（ConPTY，经 pywinpty）。

    on_output(str) 由后台读线程回调；read() 阻塞，读到 EOF 返回空串后线程退出。
    """

    def __init__(self, argv: list[str] = None, cols: int = 100, rows: int = 30,
                 on_output=None, cwd: str | None = None) -> None:
        self.argv = argv or DEFAULT_SHELL_ARGV
        self.on_output = on_output or (lambda _data: None)
        self._lock = threading.Lock()
        self._closed = False
        self.exited = False
        self.exitstatus: int | None = None

        try:
            self._pty = PtyProcess.spawn(self.argv, dimensions=(rows, cols), cwd=cwd)
        except Exception as exc:
            raise MoslabError("shell_spawn_failed", f"shell 启动失败：{exc}") from exc
        self.pid = self._pty.pid

        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        while True:
            try:
                data = self._pty.read(4096)
            except Exception:
                break
            if not data:   # EOF
                break
            try:
                self.on_output(data)
            except Exception:
                pass
        self.exited = True
        try:
            self.exitstatus = self._pty.exitstatus
        except Exception:
            self.exitstatus = None
        if not self._closed:
            self.close()

    def write(self, data: str) -> None:
        if self._closed or self.exited:
            return
        with self._lock:
            try:
                self._pty.write(data)
            except Exception as exc:
                raise MoslabError("shell_write_failed", f"写入失败：{exc}") from exc

    def resize(self, cols: int, rows: int) -> None:
        if self._closed or self.exited:
            return
        cols = max(2, min(int(cols), 500))
        rows = max(2, min(int(rows), 200))
        with self._lock:
            try:
                self._pty.setwinsize(rows, cols)
            except Exception as exc:
                raise MoslabError("shell_resize_failed", f"resize 失败：{exc}") from exc

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._pty.isalive():
                self._pty.terminate(force=True)
        except Exception:
            pass
