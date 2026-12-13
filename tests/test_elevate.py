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


def test_spawn_elevated_gui_refused(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["main.py", "--gui"])
    with pytest.raises(Exception) as e:
        elevate.spawn_elevated()
    assert getattr(e.value, "code", "") == "gui_not_supported"


def test_replacement_params():
    target, params = elevate._replacement_params(12345)
    assert "--wait-pid" in params and " 12345" in params
    assert "--no-browser" in params
    assert target.lower().endswith(("python.exe", "pythonw.exe")) or \
        target.lower().endswith(".exe")
