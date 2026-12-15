"""ShellSession (ConPTY via pywinpty) tests."""

import time

import pytest

from moslab.core.shell import ShellSession, detect_shells, scan_shells, shell_argv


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
    assert "gitbash" in ids          # Git for Windows installed on this machine
    assert "wsl" not in ids          # no WSL distro installed on this machine
    for s in shells:
        assert shell_argv(s["id"])   # every detected shell has launch args


def test_shell_argv_unknown():
    assert shell_argv("not_a_shell") is None


def test_scan_shells_persists_cache():
    r = scan_shells()
    assert r["total"] >= 2                       # powershell + cmd must exist
    assert all("path" in it for it in r["items"])
    from moslab.core.apppaths import base_dir
    from pathlib import Path
    cache = Path(base_dir()) / "data" / "shell_scan.json"
    assert cache.is_file()                       # scan cache persisted


def test_detect_shells_after_scan_consistent():
    a = detect_shells()
    b = detect_shells()
    assert {s["id"] for s in a} == {s["id"] for s in b}   # registry is stable


def test_shell_prompt_and_echo(session_factory):
    chunks, cb = _collect()
    s = ShellSession(["powershell.exe", "-NoLogo"], cols=100, rows=30, on_output=cb)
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
    s = ShellSession(shell_argv("cmd"), cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, ">")
    s.write("echo CMD_ECHO_OK\r\n")
    resp = _wait_for(chunks, "CMD_ECHO_OK")
    assert "CMD_ECHO_OK" in resp


def test_shell_gitbash_echo(session_factory):
    chunks, cb = _collect()
    s = ShellSession(shell_argv("gitbash"), cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, "$")
    s.write("echo BASH_ECHO_OK\r\n")
    resp = _wait_for(chunks, "BASH_ECHO_OK")
    assert "BASH_ECHO_OK" in resp


def test_shell_resize(session_factory):
    chunks, cb = _collect()
    s = ShellSession(["powershell.exe", "-NoLogo"], cols=80, rows=24, on_output=cb)
    session_factory.append(s)
    _wait_for(chunks, "PS ")
    s.resize(120, 40)   # passes if no exception is raised
    s.write("$Host.UI.RawUI.WindowSize\r\n")
    _wait_for(chunks, "Width", 10)


def test_shell_exit(session_factory):
    chunks, cb = _collect()
    s = ShellSession(["powershell.exe", "-NoLogo"], cols=80, rows=24, on_output=cb)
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
        ShellSession(["definitely_not_a_real_binary_xyz.exe"], cols=80, rows=24)


def test_integrated_argv_powershell():
    """Shell-integration injection: PowerShell gets an encoded prompt override,
    cmd gets the PROMPT template, unhandled shells pass through unchanged."""
    import base64

    from moslab.core.shell import _INT_PWSH_SCRIPT, shell_integrated_argv

    argv = shell_integrated_argv("powershell", [r"C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", "-NoLogo"])
    assert argv[1:4] == ["-NoLogo", "-NoExit", "-EncodedCommand"]
    enc = argv[4]
    script = base64.b64decode(enc).decode("utf-16-le")
    assert script == _INT_PWSH_SCRIPT
    assert "133;D;" in script and "133;A" in script and "9;9;" in script and "133;B" in script

    argv = shell_integrated_argv("cmd", [r"C:/Windows/System32/cmd.exe"])
    assert argv[1] == "/k" and "133;A" in argv[2] and "$P$G" in argv[2]

    argv = shell_integrated_argv("gitbash", [r"C:/Program Files/Git/bin/bash.exe", "-i", "-l"])
    assert argv == [r"C:/Program Files/Git/bin/bash.exe", "-i", "-l"]
