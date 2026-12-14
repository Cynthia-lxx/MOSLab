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
    # GUI dev launch: the replacement prefers the console-less interpreter so
    # the elevated client does not flash a terminal (pythonw sibling exists in
    # venvs; the dev launcher exe keeps sys.executable)
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(elevate.__file__))))
    monkeypatch.setattr(sys, "argv", [os.path.join(root, "main.py"), "--gui"])
    target, params = elevate._replacement_params(12345)
    sibling = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
    if os.path.basename(sys.executable).lower() == "python.exe" and os.path.isfile(sibling):
        assert target.lower() == sibling.lower()
    else:
        assert target.lower() == sys.executable.lower()
    assert "--gui" in params and "--wait-pid" in params and " 12345" in params

    # relative argv[0] + changed cwd (dev launcher) still resolves the script
    monkeypatch.setattr(sys, "argv", ["main.py", "--gui"])
    monkeypatch.chdir(os.path.dirname(root))    # cwd without main.py
    _t, params = elevate._replacement_params(9)
    assert os.path.join(root, "main.py") in params


def test_replacement_params():
    target, params = elevate._replacement_params(12345)
    assert "--wait-pid" in params and " 12345" in params
    assert "--no-browser" in params
    assert target.lower().endswith(("python.exe", "pythonw.exe")) or \
        target.lower().endswith(".exe")
