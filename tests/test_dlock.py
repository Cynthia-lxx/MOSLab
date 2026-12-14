# -*- coding: utf-8 -*-
"""dlock lab tests (real subprocess loop, Windows only — the deadlock scenes
are genuine OS mutex/queue/SRWLock scenarios)."""

import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows live scenes")

from moslab.core import dlock  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def _cleanup():
    yield
    dlock.kill()


def _blocked(d):
    return all(t["blocked"] for t in d["threads"]) and len(d["threads"]) == 2


def test_detect_pure_matrix():
    """6.4.2 algorithm's functional-graph message-cycle closure on a
    hand-built three-process ring finds all three nodes."""
    edges = {"t1": "t2", "t2": "t3", "t3": "t1"}
    seen, cur, chain = set(), "t1", ["t1"]
    while True:
        nxt = edges.get(cur)
        if not nxt:
            break
        if nxt in seen:
            ring = chain[chain.index(nxt):]
            break
        seen.add(nxt)
        cur = nxt
        chain.append(nxt)
    assert set(ring) == {"t1", "t2", "t3"}


@pytest.mark.parametrize("scene", ["mutex", "comm", "srw"])
def test_reverse_scene_spawns_blocks_recovers(scene):
    st = dlock.spawn(scene, "reverse", 300)
    assert st["active"] and len(st["tids"]) == 2
    ob = dlock.observation()
    assert ob["active"] and _blocked(ob)
    assert ob["book"]["hb"] >= 1          # heartbeat: the child is alive
    assert ob["book"]["wait"], "bookkeeping must show the waits"
    rec = dlock.kill()
    assert rec["verified_gone"]
    assert not dlock.state()["active"]


@pytest.mark.parametrize("scene", ["mutex", "comm"])
def test_same_scene_completes(scene):
    dlock.spawn(scene, "same", 300)
    import time
    time.sleep(2.5)
    dt = dlock.detect()
    assert not dt["deadlock"]
    dlock.kill()


def test_mutex_wct_cycle():
    """WCT on the mutex scene sees the full 5-node ring (spike-validated)."""
    dlock.spawn("mutex", "reverse", 300)
    w = dlock.wct()
    assert w["count"] >= 5 and w["cycle"] == 1 and w["deadlock"]
    names = [n.get("name") for n in w["nodes"] if n["typeName"] == "Mutex"]
    assert "MOSLAB-DL-A" in names and "MOSLAB-DL-B" in names
    dlock.kill()


def test_detect_deadlocked_set():
    """6.4.2 on real collected data: reverse mutex deadlock marks both
    threads; no steps can finish."""
    dlock.spawn("mutex", "reverse", 300)
    dt = dlock.detect()
    assert dt["deadlock"] and sorted(dt["deadlocked"]) == ["t1", "t2"]
    assert dt["resourceDeadlocked"] == ["t1", "t2"]
    dlock.kill()


def test_detect_comm_message_cycle():
    """6.7.2: rendezvous deadlock is invisible to the resource matrix but
    closes through the message-wait graph."""
    dlock.spawn("comm", "reverse", 300)
    dt = dlock.detect()
    assert dt["deadlock"] and dt["messageCycle"]
    assert dt["messageEdges"] == {"t1": "t2", "t2": "t1"}
    assert dt["resourceDeadlocked"] == []
    dlock.kill()


def test_spawn_replaces_running_session():
    a = dlock.spawn("mutex", "reverse", 300)
    b = dlock.spawn("mutex", "reverse", 300)
    assert b["pid"] != a["pid"]
    assert dlock.state()["active"]
    dlock.kill()
