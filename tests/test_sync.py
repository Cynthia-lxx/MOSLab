# -*- coding: utf-8 -*-
"""Sync objects module core-layer tests (no TestClient/httpx; same pattern as test_procs.py)."""
import pytest

from moslab.core import sync
from moslab.core.errors import NotFoundError


def test_lab_state_selfcontained():
    """Lab state is self-contained: 4 objects, correct kinds, semaphore count in range."""
    st = sync.lab_state()
    assert st["pid"] > 0
    assert {it["key"] for it in st["items"]} == {"mutex", "semaphore", "event-auto", "event-manual"}
    kinds = {it["key"]: it["kind"] for it in st["items"]}
    assert kinds["mutex"] == "Mutant"
    assert kinds["semaphore"] == "Semaphore"
    assert kinds["event-auto"] == "Event"
    sem = next(it for it in st["items"] if it["key"] == "semaphore")
    assert 0 <= sem["current"] <= sem["maximum"] == 5
    man = next(it for it in st["items"] if it["key"] == "event-manual")
    assert man["type"] == "manual" and isinstance(man["signaled"], bool)


def test_lab_op_semaphore_p_v():
    """Semaphore P/V semantics: acquire decrements, release increments (release repeatedly to reach the cap first)."""
    for _ in range(6):
        st = sync.lab_op("semaphore", "release")
        it = next(i for i in st["items"] if i["key"] == "semaphore")
        if it["current"] == it["maximum"]:
            break
    before = sync.lab_state()
    cur0 = next(i for i in before["items"] if i["key"] == "semaphore")
    assert cur0["current"] == cur0["maximum"]
    after = sync.lab_op("semaphore", "acquire")
    cur1 = next(i for i in after["items"] if i["key"] == "semaphore")
    assert cur1["current"] == cur0["maximum"] - 1
    after2 = sync.lab_op("semaphore", "release")
    cur2 = next(i for i in after2["items"] if i["key"] == "semaphore")
    assert cur2["current"] == cur0["maximum"]


def test_lab_op_mutex_ownership():
    """Mutex ownership: after acquire ownedByCaller=True and available=0; release restores."""
    st = sync.lab_op("mutex", "acquire")
    m = next(i for i in st["items"] if i["key"] == "mutex")
    assert m["ownedByCaller"] is True and m["available"] == 0
    st = sync.lab_op("mutex", "release")
    m = next(i for i in st["items"] if i["key"] == "mutex")
    assert m["ownedByCaller"] is False and m["available"] == 1


def test_lab_op_event_flip():
    """Manual-reset event: unsignaled after reset, signaled after set."""
    st = sync.lab_op("event-manual", "reset")
    e = next(i for i in st["items"] if i["key"] == "event-manual")
    assert e["signaled"] is False
    st = sync.lab_op("event-manual", "set")
    e = next(i for i in st["items"] if i["key"] == "event-manual")
    assert e["signaled"] is True


def test_lab_op_invalid():
    """Invalid key/operation -> NotFoundError."""
    with pytest.raises(NotFoundError):
        sync.lab_op("nope", "acquire")
    with pytest.raises(NotFoundError):
        sync.lab_op("mutex", "set")   # mutex does not support event operations


def test_scan_aggregate_selfcontained():
    """Deep scan aggregate is self-contained: type filter correct, per-process counts match type totals, self process included."""
    agg = sync.scan(force=True)
    assert agg["total"] > 0
    assert set(agg["types"]) <= {"Mutant", "Semaphore", "Event", "Timer"}
    assert sum(agg["types"].values()) == agg["total"]
    totals = sum(p["total"] for p in agg["procs"])
    assert totals == agg["total"]
    me = next(p for p in agg["procs"] if p["pid"] == sync.os.getpid())
    assert me["total"] >= 2   # the lab's mutex+semaphore named objects are at least held by this process


def test_proc_handles_and_handle_info():
    """Details + single-handle inspection: any sync handle of this process can be duplicated and its type resolved."""
    me = sync.os.getpid()
    ph = sync.proc_handles(me)
    assert ph["total"] >= 2 and ph["truncated"] is False
    first = ph["items"][0]
    assert first["handle"].startswith("0x") and first["type"] in ("Mutant", "Semaphore", "Event", "Timer")
    info = sync.handle_info(me, int(first["handle"], 16))
    assert info["type"] == first["type"]
    assert "name" in info and "state" in info


def test_handle_info_bad_pid():
    """Nonexistent process -> NotFoundError (honest degradation)."""
    with pytest.raises(NotFoundError):
        sync.handle_info(0xDEADBEEF, 0x8)
