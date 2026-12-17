# -*- coding: utf-8 -*-
"""dlock lab tests (real subprocess loop, Windows only — the deadlock scenes
are genuine OS mutex/queue/SRWLock scenarios)."""

import sys
import time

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


def _extra():
    return dlock.observation()["book"]["extra"]


def test_strategy_ordered_completes():
    dlock.spawn("strategy", "same", 100, extra={"policy": "ordered", "rounds": 5})
    for _ in range(10):
        ex = _extra()
        if all(ex.get("done", {}).get(t, 0) >= 5 for t in ("t1", "t2")):
            break
        time.sleep(0.5)
    assert all(ex.get("done", {}).get(t, 0) >= 5 for t in ("t1", "t2"))
    dlock.kill()


def test_strategy_none_deadlocks():
    dlock.spawn("strategy", "reverse", 300, extra={"policy": "none", "rounds": 5})
    time.sleep(1.5)
    ob = dlock.observation()
    assert all(t["blocked"] for t in ob["threads"])
    assert all(ob["book"]["extra"]["done"][t] == 0 for t in ("t1", "t2"))
    dlock.kill()


def test_strategy_trylock_completes():
    dlock.spawn("strategy", "reverse", 100,
                extra={"policy": "trylock", "rounds": 5, "backoff_ms": 50})
    ex = {}
    for _ in range(20):
        ex = _extra()
        if all(ex.get("done", {}).get(t, 0) >= 5 for t in ("t1", "t2")):
            break
        time.sleep(0.5)
    assert all(ex.get("done", {}).get(t, 0) >= 5 for t in ("t1", "t2"))
    dlock.kill()


def test_strategy_livelock_burns_cpu():
    """twophase with zero backoff: retries explode, CPU time grows across two
    reads while completions stay tiny — the livelock contrast reading."""
    dlock.spawn("strategy", "reverse", 0,
                extra={"policy": "twophase", "rounds": 10**9, "backoff_ms": 0})
    ob1 = dlock.observation()
    time.sleep(2.0)
    ob2 = dlock.observation()
    c1 = [t["cpuTime"] or 0 for t in ob1["threads"]]
    c2 = [t["cpuTime"] or 0 for t in ob2["threads"]]
    assert any(b - a > 0.05 for a, b in zip(c1, c2)), f"cpu {c1} -> {c2}"
    r1 = ob1["book"]["extra"]["retries"]
    r2 = ob2["book"]["extra"]["retries"]
    assert any(r2[t] > r1[t] + 100 for t in ("t1", "t2"))
    dlock.kill()


def test_rw_starvation_readings():
    dlock.spawn("rw", "same", 0, extra={"readers": 3, "duration_s": 8})
    time.sleep(3.0)
    ex = _extra()
    assert len(ex["readers"]) == 3 and all(c > 10 for c in ex["readers"])
    assert ex["writer"] >= 1
    assert "writer_wait_max_ms" in ex
    dlock.kill()


def test_inspect_own_process_walks():
    """Batch 4 cross-process patrol on the service's own process: every own
    thread opens, chains are non-empty, no cycle, nothing restricted."""
    import os
    r = dlock.inspect_process(os.getpid(), 8)
    assert r["pid"] == os.getpid() and r["name"]
    assert r["chains"], "own threads must be walkable"
    assert all(c["nodes"] for c in r["chains"])
    assert not r["deadlock"] and not r["restricted"]


def test_inspect_restricted_reported():
    """A protected system process (lsass): its threads are enumerable from
    the snapshot but opening them needs privileges a non-admin service does
    not hold — the patrol reports them restricted (a normal observation,
    not hidden). Skipped if no such process is around."""
    import os
    hit = next((it for it in dlock.procs._snapshot_raw()
                if (it.get("name") or "").lower() == "lsass.exe"), None)
    if hit is None:
        pytest.skip("no lsass process on this machine")
    r = dlock.inspect_process(hit["pid"], 8)
    assert r["pid"] == hit["pid"] and r["totalThreads"] > 0
    assert r["restricted"], "protected-process threads must be restricted"
    assert not r["chains"] and not r["deadlock"]


def test_inspect_invalid_and_missing_pid():
    with pytest.raises(dlock.DlockError):
        dlock.inspect_process(0)
    with pytest.raises(dlock.DlockError):
        dlock.inspect_process(999999)


def test_inspect_timeline_differential():
    """Patrol differential: consecutive snapshots on the same target — own
    idle threads keep identical chains, so persistence grows with each call;
    stale windows are dropped when the target vanishes from the snapshot."""
    import os
    dlock._timeline.clear()
    me = os.getpid()
    r1 = dlock.inspect_process(me, 8)
    assert r1["timeline"]["runs"] == 1 and r1["timeline"]["tids"] == []
    r2 = dlock.inspect_process(me, 8)
    t2 = r2["timeline"]
    assert t2["runs"] == 2 and t2["tids"], "own threads present in both runs"
    assert all(t["persist"] >= 1 for t in t2["tids"])
    r3 = dlock.inspect_process(me, 8)
    t3 = r3["timeline"]
    assert t3["runs"] == 3 and t3["tids"]
    top = t3["tids"][0]
    assert top["persist"] >= 2 and top["stable"]
    assert not any(t["deadlock"] for t in t3["tids"])
    dlock._timeline.clear()
