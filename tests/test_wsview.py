# -*- coding: utf-8 -*-
"""wsview core tests (read-only paths only; runs against the test process itself)."""
import os
import sys

import pytest

sys.path.insert(0, ".")
from moslab.core import wsview
from moslab.core.errors import MoslabError


def test_overview_self():
    r = wsview.overview(os.getpid())
    assert r["pid"] == os.getpid() and r["self"] is True
    assert r["name"], "self process should have an image name"
    assert r["pages"] > 100, "a python process has thousands of WS pages"
    assert r["resident"] == r["pages"]           # quick layer: no EX split yet
    assert r["transition"] is None and r["locked"] is None   # EX-only facts absent
    assert r["shared"] + r["private"] == r["pages"]
    assert r["shared"] > 0, "system DLLs always contribute shared pages"
    hist = r["share_hist"]
    assert all(int(k) in range(0, 8) for k in hist)          # share count fits 3 bits
    assert hist.get("7", 0) > 0, "ntdll/kernel32 pages are shared across all processes"
    assert r["ws_bytes_h"].endswith(("MB", "KB", "GB"))


def test_scan_self_totals():
    r = wsview.scan(os.getpid(), refresh=True)
    totals = r["totals"]
    assert totals["pages"] > 100
    assert totals["shared"] + totals["private"] == totals["resident"]
    assert totals["pages"] == totals["resident"] + totals["transition"]
    assert r["share_hist"] and all(int(k) in range(0, 8) for k in r["share_hist"])
    assert r["protect_hist"], "resident pages must carry win32 protection names"
    assert r["unattributed"] == 0, "every WS page must land in a walked region"


def test_scan_self_modules():
    r = wsview.scan(os.getpid())
    mods = {m["name"].lower() for m in r["modules"]}
    assert any(n.startswith("python") for n in mods), "python image must appear"
    ntdll = [m for m in r["modules"] if m["name"].lower() == "ntdll.dll"]
    assert ntdll, "ntdll.dll is mapped into every process"
    m = ntdll[0]
    assert m["shared"] > 0 and m["pages"] > 10
    assert m["share_hist"].get("7", 0) > 0, "ntdll code pages share across processes"
    assert m["base"].startswith("0x") and m["path"].lower().endswith(".dll")
    rows_sorted = [m["pages"] for m in r["modules"]]
    assert rows_sorted == sorted(rows_sorted, reverse=True), "modules sorted by pages desc"


def test_scan_self_regions():
    r = wsview.scan(os.getpid())
    assert len(r["regions"]) > 10
    rows_sorted = [x["pages"] for x in r["regions"]]
    assert rows_sorted == sorted(rows_sorted, reverse=True)
    img = [x for x in r["regions"] if x["type"] == "image" and x["module"]]
    assert img, "image regions should carry module attribution"
    for row in img[:5]:
        assert row["resident"] == row["pages"] - row["transition"]
        assert row["pages"] >= row["shared"] + row["private"] - row["transition"]


def test_scan_cached():
    pid = os.getpid()
    r1 = wsview.scan(pid)          # already cached by earlier tests in this run
    ts1 = r1["ts"]
    r2 = wsview.scan(pid)
    assert r2["ts"] == ts1, "second call must hit the cache"
    st = wsview.scan_cached(pid)
    assert st is r2


def test_overview_bad_pid():
    with pytest.raises(MoslabError):
        wsview.overview(4_000_000)


def test_scan_bad_pid():
    with pytest.raises(MoslabError):
        wsview.scan(4_000_000)


def test_no_write_primitives_in_module():
    src = open(wsview.__file__, "r", encoding="utf-8").read()
    for banned in ("WriteProcessMemory", "VirtualAllocEx", "VirtualProtectEx",
                   "CreateRemoteThread", "VirtualFreeEx", "EmptyWorkingSet",
                   "SetProcessWorkingSetSize"):
        assert f".{banned}" not in src, f"read-only module must not call {banned}"
