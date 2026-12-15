"""procinfo tests (plan-refs R2): token / env / gdi / wsmeters / jobinfo.

All cases run against the test process itself (or a child it controls), so
they exercise the real Windows paths without needing elevated rights.
"""

import ctypes
import os
import subprocess
import time

from moslab.core import procinfo

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_k32.CreateJobObjectW.restype = ctypes.c_void_p
_k32.CreateJobObjectW.argtypes = (ctypes.c_void_p, ctypes.c_wchar_p)
_k32.AssignProcessToJobObject.argtypes = (ctypes.c_void_p, ctypes.c_void_p)
_k32.AssignProcessToJobObject.restype = ctypes.c_bool
_g32 = ctypes.WinDLL("gdi32")


def test_token_self():
    t = procinfo.token(os.getpid())
    assert t["integrity"].startswith("0x")            # "0x2000 Medium"
    assert t["elevationType"] in ("Default", "Full", "Limited")
    assert isinstance(t["virtualization"], bool)
    assert t["groups"], "self token must resolve at least the primary group"
    assert t["privileges"], "self token has enabled privileges"
    names = [g["name"] for g in t["groups"]]
    assert any("Users" in n or "Authenticated" in n for n in names if n)


def test_env_self():
    e = procinfo.env(os.getpid())
    assert e["count"] > 0
    assert e["wow64"] is False                        # venv python is x64
    assert not e["truncated"]                         # 1 MiB cap is plenty here
    d = {it["key"]: it["value"] for it in e["items"]}
    assert "PATH" in d and len(d["PATH"]) > 0         # stable across launch contexts


def test_gdi_self_histogram():
    # create known objects so the histogram has ground truth
    brush = _g32.CreateSolidBrush(0x00FF00AA)
    pen = _g32.CreatePen(0, 2, 0x123456)
    dc = _g32.CreateCompatibleDC(None)
    g = procinfo.gdi(os.getpid())
    assert g["user"] >= 1                             # every console process owns USER objects
    assert g["gdi"] >= 3
    detail = g["detail"]
    assert detail is not None, "own-process GdiSharedHandleTable walk must succeed"
    assert detail["stride"] == 24
    by_type = {t["type"]: t["count"] for t in detail["types"]}
    assert sum(by_type.values()) == g["gdi"]          # walked own entries == GetGuiResources
    assert by_type.get("Brush", 0) >= 1               # solid brush
    assert by_type.get("DC", 0) >= 1                  # compatible DC
    assert by_type.get("Pen", 0) >= 1                 # pen (offset-12 type byte, not base type)
    _g32.DeleteObject(brush)
    _g32.DeleteObject(pen)
    _g32.DeleteDC(dc)


def test_wsmeters_self():
    w = procinfo.wsmeters(os.getpid())
    assert w["io"]["readOps"] > 0                     # we just read our own .py files
    assert w["pools"]["paged"] > 0
    # ws classification: 0xC0000001 on Win11 24H2 (honest null), dict elsewhere
    assert w["ws"] is None or isinstance(w["ws"], dict)


def test_jobinfo_self_with_named_job():
    jh = _k32.CreateJobObjectW(None, "Local\\moslab_test_job")
    assert jh, "CreateJobObjectW failed"
    try:
        assert _k32.AssignProcessToJobObject(ctypes.c_void_p(jh), ctypes.c_void_p(-1))
        child = subprocess.Popen(["cmd", "/c", "ping -n 5 127.0.0.1 > nul"],
                                 creationflags=0x4)    # CREATE_SUSPENDED
        try:
            assert _k32.AssignProcessToJobObject(ctypes.c_void_p(jh),
                                                 ctypes.c_void_p(child._handle))
            time.sleep(0.3)                           # let the handle table settle
            j = procinfo.jobinfo(os.getpid())
            mine = [x for x in j["jobs"]
                    if x["name"] and "moslab_test_job" in x["name"]]
            assert mine, f"named job not found in {j}"
            job = mine[0]
            assert "0x" in job["handle"]
            assert isinstance(job["limitFlags"], list)
            assert os.getpid() in job["members"]
            assert child.pid in job["members"]
            assert job["peakJobMemory"] > 0
        finally:
            child.kill()
            child.wait()
    finally:
        _k32.CloseHandle(jh)


def test_jobinfo_other_pid_without_job():
    # a fresh cmd child has no job membership we can observe (its inherited
    # job is the launcher's, not a handle it owns) — the endpoint must not
    # raise and must report total 0 or list observable jobs
    child = subprocess.Popen(["cmd", "/c", "ping -n 2 127.0.0.1 > nul"])
    try:
        j = procinfo.jobinfo(child.pid)
        assert j["pid"] == child.pid
        assert j["total"] == len(j["jobs"])
    finally:
        child.kill()
        child.wait()
