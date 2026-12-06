"""ShellSession (ConPTY via pywinpty) tests."""

import time

import pytest

from moslab.core.shell import ShellSession, detect_shells, shell_command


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


def test_detect_shells():
    shells = detect_shells()
    ids = {s["id"] for s in shells}
    assert "powershell" in ids
    assert "cmd" in ids
    for s in shells:
        assert shell_command(s["id"])  # 每个探测结果都能取到命令行


def test_shell_command_unknown():
    assert shell_command("not_a_shell") is None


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


def test_shell_cmd_echo(session_factory):
    chunks, cb = _collect()
    cmd_line = shell_command("cmd")
    s = ShellSession(cmd_line, cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, ">")
    s.write("echo CMD_ECHO_OK\r\n")
    resp = _wait_for(chunks, "CMD_ECHO_OK")
    assert "CMD_ECHO_OK" in resp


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
