# -*- coding: utf-8 -*-
"""wslab core tests (runs against the test process itself; self-process only
for locking — the cross-process case has no user-mode API by design)."""
import os
import sys

import pytest

sys.path.insert(0, ".")
from moslab.core import wslab
from moslab.core.errors import MoslabError


def test_snapshot_self():
    r = wslab.snapshot(os.getpid())
    assert r["pid"] == os.getpid() and r["self"] is True
    assert r["writable"] is True
    assert r["ws_bytes"] > 1_000_000
    assert r["page_faults"] > 0
    assert 0 < r["limits"]["min_bytes"] <= r["limits"]["max_bytes"]
    assert r["limits"]["initial"]["min_bytes"] > 0


def test_system_info():
    r = wslab.system_info()
    assert r["commit_limit"] > r["commit_total"] > 0
    assert r["phys_total"] > 0
    assert r["page_size"] == 4096
    assert r["commit_total_h"].endswith(("MB", "GB"))
    for p in r["pagefiles"]:
        assert p["name"].lower().endswith(".sys") and p["total"] > 0


def test_trim_self_shrinks_ws():
    r = wslab.trim(os.getpid())
    assert r["after"]["ws_bytes"] < r["before"]["ws_bytes"]
    assert r["after"]["page_faults"] >= r["before"]["page_faults"]
    assert r["before"]["ws_bytes"] > 1_000_000


def test_limits_roundtrip():
    pid = os.getpid()
    before = wslab.snapshot(pid)["limits"]
    r = wslab.set_limits(pid, 16 * 1048576, 64 * 1048576)
    assert r["limits"]["min_bytes"] == 16 * 1048576
    assert r["limits"]["max_bytes"] == 64 * 1048576
    wslab.set_limits(pid, before["min_bytes"], before["max_bytes"])
    after = wslab.snapshot(pid)["limits"]
    assert after["min_bytes"] == before["min_bytes"]
    assert after["max_bytes"] == before["max_bytes"]


def test_limits_validation():
    with pytest.raises(MoslabError) as ei:
        wslab.set_limits(os.getpid(), 64 * 1048576, 16 * 1048576)
    assert ei.value.code == "wsl_bad_limits"


def test_lock_lifecycle_cross_check():
    pid = os.getpid()
    from moslab.core import wsview
    st = wslab.alloc_lock(8)
    assert st["active"] and st["pages"] == 2048
    with pytest.raises(MoslabError):
        wslab.alloc_lock(8)   # second block rejected
    sc = wsview.scan(pid, refresh=True)
    assert sc["totals"]["locked"] >= st["pages"], "wsview EX scan must see the locked pages"
    wslab.unlock_free()
    sc = wsview.scan(pid, refresh=True)
    assert sc["totals"]["locked"] == 0
    assert wslab.lock_state() == {"active": False}
    with pytest.raises(MoslabError):
        wslab.unlock_free()   # nothing left to free


def test_lock_self_only_guard_documented():
    # locking is process-local; the guard lives in the API surface (POST /lock
    # has no pid parameter at all) — assert the contract holds here
    import inspect
    assert "pid" not in inspect.signature(wslab.alloc_lock).parameters
    assert "pid" not in inspect.signature(wslab.unlock_free).parameters


def test_snapshot_bad_pid():
    with pytest.raises(MoslabError):
        wslab.snapshot(4_000_000)


def test_trim_bad_pid():
    with pytest.raises(MoslabError):
        wslab.trim(4_000_000)
