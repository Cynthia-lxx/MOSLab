"""ShellSession (ConPTY via pywinpty) tests."""

import time

import pytest

from moslab.core.shell import ShellSession


@pytest.fixture(scope="module")
def session_factory():
    created = []
    yield created
    for s in created:
        s.close()


def _collect():
    chunks = []
    return chunks, lambda data: chunks.append(data)


def _wait_for(chunks, needle, timeout=15.0):
    deadline = time.time() + timeout
    acc = ""
    while time.time() < deadline:
        acc = "".join(chunks)
        if needle in acc:
            return acc
        time.sleep(0.2)
    return acc


def test_shell_prompt_and_echo(session_factory):
    chunks, cb = _collect()
    s = ShellSession("powershell.exe -NoLogo", cols=100, rows=30, on_output=cb)
    session_factory.append(s)
    assert s.pid > 0
    banner = _wait_for(chunks, "PS ")
    assert "PS " in banner
    chunks.clear()
    s.write("echo MOSLAB_TEST_ECHO\r\n")
    resp = _wait_for(chunks, "MOSLAB_TEST_ECHO")
    assert "MOSLAB_TEST_ECHO" in resp


def test_shell_resize(session_factory):
    chunks, cb = _collect()
    s = ShellSession("powershell.exe -NoLogo", cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, "PS ")
    s.resize(120, 40)   # 不抛异常即通过
    s.write("$Host.UI.RawUI.WindowSize\r\n")
    _wait_for(chunks, "Width", 10)


def test_shell_exit(session_factory):
    chunks, cb = _collect()
    s = ShellSession("powershell.exe -NoLogo", cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, "PS ")
    s.write("exit\r\n")
    deadline = time.time() + 10
    while time.time() < deadline and not s.exited:
        time.sleep(0.2)
    assert s.exited
    assert s.exitstatus == 0


def test_shell_rejects_bad_command():
    with pytest.raises(Exception):
        ShellSession("definitely_not_a_real_binary_xyz.exe", cols=80, rows=24)
