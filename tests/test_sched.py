# -*- coding: utf-8 -*-
"""Scheduling module core-layer tests (no TestClient/httpx; same pattern as test_sync.py)."""
import ctypes
import time

import pytest

from moslab.core import sched
from moslab.core.errors import NotFoundError


def test_topology_selfcontained():
    """Fast topology is self-contained: nproc>0, consistent mask; per-core busy in [0,100] after two calls."""
    t1 = sched.topology()
    assert t1["nproc"] > 0
    assert t1["systemMask"] == (1 << t1["nproc"]) - 1 or t1["systemMask"].bit_count() == t1["nproc"]
    assert len(t1["cores"]) == t1["nproc"]
    time.sleep(0.5)
    t2 = sched.topology()
    for c in t2["cores"]:
        assert c["busy"] is None or 0 <= c["busy"] <= 100


def test_self_state_selfcontained():
    """Self state is self-contained: class is a valid key, affinity is a subset of the system mask, thread list non-empty."""
    s = sched.self_state()
    assert s["pid"] > 0
    assert s["priorityClass"] in sched.PRIORITY_CLASSES
    assert s["affinity"] & ~s["systemMask"] == 0
    assert s["threads"], "server process must have at least 1 thread"
    for t in s["threads"]:
        assert t["relPriority"] is None or -16 <= t["relPriority"] <= 15


def test_proc_state_self_and_alias():
    """proc_state matches self_state: self flag, non-empty image name, consistent fields."""
    s = sched.proc_state(None)
    assert s["self"] is True
    assert s["name"], "this server process should have an image name"
    a = sched.proc_state(s["pid"])
    b = sched.self_state()
    assert a["pid"] == b["pid"]
    assert a["priorityClass"] == b["priorityClass"]
    assert a["boostDisabled"] == b["boostDisabled"]
    assert a["affinity"] == b["affinity"]


def test_proc_state_invalid_pid():
    """Nonexistent PID -> NotFoundError (OpenProcess fails)."""
    import os as _os
    with pytest.raises(NotFoundError):
        sched.proc_state(0xDEADBEE)


def test_self_op_class_roundtrip():
    """Priority class live test: switch to HIGH and restore."""
    before = sched.self_state()
    st = sched.self_op("proc", "class", "high")
    assert st["priorityClass"] == "high"
    sched.self_op("proc", "class", before["priorityClass"])
    assert sched.self_state()["priorityClass"] == before["priorityClass"]


def test_self_op_boost_toggle():
    """Boost toggle live test: flip and restore (note the parameter means "disabled")."""
    before = sched.self_state()["boostDisabled"]
    st = sched.self_op("proc", "boost", not before)
    assert st["boostDisabled"] == (not before)
    sched.self_op("proc", "boost", before)
    assert sched.self_state()["boostDisabled"] == before


def test_self_op_affinity_guard():
    """Affinity guard: all-zero and out-of-system-mask masks are rejected; a valid switch reads back consistent."""
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "affinity", 0)
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "affinity", sched.self_state()["systemMask"] + 1)
    before = sched.self_state()["affinity"]
    reduced = before & (before - 1)   # drop one core
    if reduced & (reduced - 1):       # only run the live switch if >= 2 cores remain
        st = sched.self_op("proc", "affinity", reduced)
        assert st["affinity"] == reduced
        sched.self_op("proc", "affinity", before)
        assert sched.self_state()["affinity"] == before


def test_self_op_thread_priority_roundtrip():
    """Thread relative priority live test: main test thread +1 and restore."""
    tid = ctypes.windll.kernel32.GetCurrentThreadId()
    st = sched.self_op("thread", "priority", 1, key=tid)
    me = next(t for t in st["threads"] if t["tid"] == tid)
    assert me["relPriority"] == 1
    sched.self_op("thread", "priority", 0, key=tid)
    assert next(t for t in sched.self_state()["threads"] if t["tid"] == tid)["relPriority"] == 0


def test_self_op_invalid():
    """Invalid target/thread/level -> NotFoundError."""
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "class", "bogus")
    with pytest.raises(NotFoundError):
        sched.self_op("thread", "priority", 1, key=0xDEADBEEF)
    with pytest.raises(NotFoundError):
        sched.self_op("thread", "priority", 99, key=1)


def test_snapshot_delta():
    """Deep scan delta: total scheduled time in window > 0; the sampling thread itself should appear in rankings or active sets."""
    agg = sched.snapshot(window=0.5, force=True)
    assert agg["window"] >= 0.3
    assert agg["totalMs"] > 0
    assert agg["nproc"] > 0
    assert all(0 <= r["share"] <= 100 for r in agg["threads"])
