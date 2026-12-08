# -*- coding: utf-8 -*-
"""同步对象版块 core 层测试（不依赖 TestClient/httpx，范式同 test_procs.py）。"""
import pytest

from moslab.core import sync
from moslab.core.errors import NotFoundError


def test_lab_state_selfcontained():
    """实验台状态自含：4 个对象、类型正确、信号量计数在界内。"""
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
    """信号量 P/V 语义：acquire 减 1、release 加 1（先连发 release 回到上限）。"""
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
    """互斥体所有权：acquire 后 ownedByCaller=True、available=0，release 复原。"""
    st = sync.lab_op("mutex", "acquire")
    m = next(i for i in st["items"] if i["key"] == "mutex")
    assert m["ownedByCaller"] is True and m["available"] == 0
    st = sync.lab_op("mutex", "release")
    m = next(i for i in st["items"] if i["key"] == "mutex")
    assert m["ownedByCaller"] is False and m["available"] == 1


def test_lab_op_event_flip():
    """手动重置事件：reset 后无信号、set 后有信号。"""
    st = sync.lab_op("event-manual", "reset")
    e = next(i for i in st["items"] if i["key"] == "event-manual")
    assert e["signaled"] is False
    st = sync.lab_op("event-manual", "set")
    e = next(i for i in st["items"] if i["key"] == "event-manual")
    assert e["signaled"] is True


def test_lab_op_invalid():
    """非法 key/操作 → NotFoundError。"""
    with pytest.raises(NotFoundError):
        sync.lab_op("nope", "acquire")
    with pytest.raises(NotFoundError):
        sync.lab_op("mutex", "set")   # mutex 不支持事件操作


def test_scan_aggregate_selfcontained():
    """深扫聚合自含：类型过滤正确、进程计数与类型汇总一致、自身进程在内。"""
    agg = sync.scan(force=True)
    assert agg["total"] > 0
    assert set(agg["types"]) <= {"Mutant", "Semaphore", "Event", "Timer"}
    assert sum(agg["types"].values()) == agg["total"]
    totals = sum(p["total"] for p in agg["procs"])
    assert totals == agg["total"]
    me = next(p for p in agg["procs"] if p["pid"] == sync.os.getpid())
    assert me["total"] >= 2   # 实验台至少 mutex+semaphore 命名对象已被本进程持有


def test_proc_handles_and_handle_info():
    """明细 + 单句柄检视：本进程任一同步句柄可复制、类型可解析。"""
    me = sync.os.getpid()
    ph = sync.proc_handles(me)
    assert ph["total"] >= 2 and ph["truncated"] is False
    first = ph["items"][0]
    assert first["handle"].startswith("0x") and first["type"] in ("Mutant", "Semaphore", "Event", "Timer")
    info = sync.handle_info(me, int(first["handle"], 16))
    assert info["type"] == first["type"]
    assert "name" in info and "state" in info


def test_handle_info_bad_pid():
    """不存在的进程 → NotFoundError（诚实降级）。"""
    with pytest.raises(NotFoundError):
        sync.handle_info(0xDEADBEEF, 0x8)
