# -*- coding: utf-8 -*-
"""Elevated restart helpers (handshake wait, declined request, GUI refusal)."""

import ctypes
import os
import subprocess
import sys
import time

import pytest

from moslab.core import elevate


def test_is_admin_bool():
    assert isinstance(elevate.is_admin(), bool)


def test_wait_pid_exit_semantics():
    # terminated child (venv launcher keeps its pid alive briefly): the
    # wait must return on the signaled process object, not on existence
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    time.sleep(0.5)
    assert elevate.wait_pid_exit(p.pid, 5) is True
    # alive pid -> timeout False; garbage pid -> True
    assert elevate.wait_pid_exit(os.getpid(), 0.3) is False
    assert elevate.wait_pid_exit(4000000, 0.5) is True
    q = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3)"])
    time.sleep(0.5)
    assert elevate.wait_pid_exit(q.pid, 0.4) is False
    q.kill()
    time.sleep(0.4)
    assert elevate.wait_pid_exit(q.pid, 5) is True


def test_spawn_elevated_declined(monkeypatch):
    def fake(*_a):
        ctypes.set_last_error(elevate.ERROR_CANCELLED)
        return 0
    monkeypatch.setattr(elevate.shell32, "ShellExecuteW", fake)
    with pytest.raises(Exception) as e:
        elevate.spawn_elevated(wait_pid=1)
    assert getattr(e.value, "code", "") == "elevation_declined"


def test_replacement_params_gui_windowed_target(monkeypatch):
    # GUI dev launch: the replacement prefers the venv pythonw (console-less,
    # full dependency context); a bare base interpreter cannot import deps
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(elevate.__file__))))
    monkeypatch.setattr(sys, "argv", [os.path.join(root, "main.py"), "--gui"])
    target, params = elevate._replacement_params(12345)
    venv_pw = os.path.join(sys.prefix, "Scripts", "pythonw.exe")
    if os.path.isfile(venv_pw):
        assert target.lower() == venv_pw.lower()
    else:
        assert target.lower() == sys.executable.lower()
    assert "--gui" in params and "--wait-pid" in params and " 12345" in params

    # server mode keeps the console flavor of the same venv
    monkeypatch.setattr(sys, "argv", [os.path.join(root, "main.py")])
    target, _ = elevate._replacement_params(1)
    assert target.lower() == os.path.join(sys.prefix, "Scripts", "python.exe").lower() \
        if os.path.isfile(os.path.join(sys.prefix, "Scripts", "python.exe")) \
        else target == sys.executable

    # relative argv[0] + changed cwd (dev launcher) still resolves the script
    monkeypatch.setattr(sys, "argv", ["main.py", "--gui"])
    monkeypatch.chdir(os.path.dirname(root))    # cwd without main.py
    _t, params = elevate._replacement_params(9)
    assert os.path.join(root, "main.py") in params


def test_venv_root_recovers_reexec_base_interpreter(monkeypatch):
    # live shape: the process image is the base interpreter (uv trampoline
    # re-exec); the venv is only reachable through sys.path — the walk must
    # recover it, otherwise the elevated child would die on imports
    real_sp = None
    for entry in sys.path:
        if entry and os.path.basename(entry).lower() == "site-packages" and \
                os.path.isfile(os.path.join(os.path.dirname(os.path.dirname(entry)), "pyvenv.cfg")):
            real_sp = entry
            break
    if real_sp is None:
        pytest.skip("test interpreter is not a venv")
    monkeypatch.setattr(sys, "prefix", sys.base_prefix)          # re-exec'd base: prefix == base
    monkeypatch.setattr(sys, "path", [p for p in sys.path if p] + [real_sp])
    assert os.path.normcase(elevate._venv_root() or "") == os.path.normcase(os.path.dirname(os.path.dirname(real_sp)))
    # and the target becomes the venv interpreter, not the bare base
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(elevate.__file__))))
    monkeypatch.setattr(sys, "argv", [os.path.join(root, "main.py"), "--gui"])
    assert elevate._interpreter_target(True).lower().endswith("pythonw.exe")


def test_replacement_params():
    target, params = elevate._replacement_params(12345)
    assert "--wait-pid" in params and " 12345" in params
    assert "--no-browser" in params
    assert target.lower().endswith(("python.exe", "pythonw.exe")) or \
        target.lower().endswith(".exe")
