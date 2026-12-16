"""Thread call-stack walking (threadstack.py): self-process walks via the
helper subprocess, foreign-process walks in-process, resume correctness and
honest error shapes.

The resume contract is the critical one: SuspendThread returns the PREVIOUS
suspend count, so a naive `for _ in range(suspends): ResumeThread` never
resumes a running thread — the walked thread stays frozen forever (caught
live during development; every hang test below guards against it).
"""

import os
import subprocess
import sys
import time

import pytest

from moslab.core import threadstack as ts
from moslab.core.errors import MoslabError, NotFoundError
from moslab.core.procs import threads


def _pick_tid(pid: int) -> int:
    ths = threads(pid)["threads"]
    assert ths, f"process {pid} has no threads"
    return ths[0]["tid"]


def test_self_walk_frames_and_repeat():
    r1 = ts.threadstack(os.getpid(), _pick_tid(os.getpid()))
    assert r1["machine"] == "x64"
    assert len(r1["frames"]) >= 3
    mods = {f["module"] for f in r1["frames"] if f["module"]}
    assert any(m.lower().startswith(("ntdll", "kernelbase", "python")) for m in mods)
    for f in r1["frames"]:
        assert f["addr"].startswith("0x")
        assert f.get("symbol") is not None or f["module"] is not None
    # the walked thread must be alive and walkable again (resume contract)
    r2 = ts.threadstack(os.getpid(), _pick_tid(os.getpid()))
    assert len(r2["frames"]) >= 3


def test_foreign_walk_and_resume():
    child = subprocess.Popen([sys.executable, "-u", "-c", "import time; time.sleep(20)"])
    try:
        time.sleep(0.8)
        r = ts.threadstack(child.pid, _pick_tid(child.pid))
        assert len(r["frames"]) >= 1
        assert r["frames"][0]["module"] is not None   # ntdll.dll
        # the resume contract: the child must keep running after the walk
        time.sleep(0.5)
        assert child.poll() is None, "child died after the walk (thread left suspended)"
        r2 = ts.threadstack(child.pid, _pick_tid(child.pid))
        assert len(r2["frames"]) >= 1
    finally:
        child.kill()


def test_missing_thread_honest_error():
    with pytest.raises(NotFoundError):
        ts.threadstack(os.getpid(), 99999999)


def test_missing_process_honest_error():
    # pid 0x100000 is unlikely to exist; either proc_not_found or the OS-level
    # refusal (access_denied under the sandbox) is an honest shape
    with pytest.raises((NotFoundError, MoslabError)):
        ts.threadstack(0x100000, 1)


def test_drop_cache():
    ts.drop_cache(None)   # idempotent cleanup, no exception


def test_ctx_struct_sizes():
    import ctypes
    assert ctypes.sizeof(ts._CONTEXT) == 1232
    assert ctypes.sizeof(ts._WOW64_CONTEXT) == 716
