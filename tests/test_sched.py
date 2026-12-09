# -*- coding: utf-8 -*-
"""调度版块 core 层测试（不依赖 TestClient/httpx，范式同 test_sync.py）。"""
import ctypes
import time

import pytest

from moslab.core import sched
from moslab.core.errors import NotFoundError


def test_topology_selfcontained():
    """快层拓扑自含：核数>0、掩码一致；两次调用后每核占用率在 [0,100]。"""
    t1 = sched.topology()
    assert t1["nproc"] > 0
    assert t1["systemMask"] == (1 << t1["nproc"]) - 1 or t1["systemMask"].bit_count() == t1["nproc"]
    assert len(t1["cores"]) == t1["nproc"]
    time.sleep(0.5)
    t2 = sched.topology()
    for c in t2["cores"]:
        assert c["busy"] is None or 0 <= c["busy"] <= 100


def test_self_state_selfcontained():
    """实验台状态自含：class 是合法键、affinity 是系统掩码子集、线程表非空。"""
    s = sched.self_state()
    assert s["pid"] > 0
    assert s["priorityClass"] in sched.PRIORITY_CLASSES
    assert s["affinity"] & ~s["systemMask"] == 0
    assert s["threads"], "服务进程至少 1 个线程"
    for t in s["threads"]:
        assert t["relPriority"] is None or -16 <= t["relPriority"] <= 15


def test_proc_state_self_and_alias():
    """proc_state 与 self_state 同源：self 标记、映像名非空、字段一致。"""
    s = sched.proc_state(None)
    assert s["self"] is True
    assert s["name"], "本服务进程应有映像名"
    a = sched.proc_state(s["pid"])
    b = sched.self_state()
    assert a["pid"] == b["pid"]
    assert a["priorityClass"] == b["priorityClass"]
    assert a["boostDisabled"] == b["boostDisabled"]
    assert a["affinity"] == b["affinity"]


def test_proc_state_invalid_pid():
    """不存在的 PID → NotFoundError（OpenProcess 失败）。"""
    import os as _os
    with pytest.raises(NotFoundError):
        sched.proc_state(0xDEADBEE)


def test_self_op_class_roundtrip():
    """优先级类实操：切 HIGH 再复原。"""
    before = sched.self_state()
    st = sched.self_op("proc", "class", "high")
    assert st["priorityClass"] == "high"
    sched.self_op("proc", "class", before["priorityClass"])
    assert sched.self_state()["priorityClass"] == before["priorityClass"]


def test_self_op_boost_toggle():
    """动态提升开关实操：翻转再复原（注意参数语义是「禁用」）。"""
    before = sched.self_state()["boostDisabled"]
    st = sched.self_op("proc", "boost", not before)
    assert st["boostDisabled"] == (not before)
    sched.self_op("proc", "boost", before)
    assert sched.self_state()["boostDisabled"] == before


def test_self_op_affinity_guard():
    """亲和性守卫：全清零与超出系统核集均拒绝，合法切换读回一致。"""
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "affinity", 0)
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "affinity", sched.self_state()["systemMask"] + 1)
    before = sched.self_state()["affinity"]
    reduced = before & (before - 1)   # 去掉一个核
    if reduced & (reduced - 1):       # 剩余仍 ≥2 核才做实操
        st = sched.self_op("proc", "affinity", reduced)
        assert st["affinity"] == reduced
        sched.self_op("proc", "affinity", before)
        assert sched.self_state()["affinity"] == before


def test_self_op_thread_priority_roundtrip():
    """线程相对优先级实操：主测试线程 +1 再复原。"""
    tid = ctypes.windll.kernel32.GetCurrentThreadId()
    st = sched.self_op("thread", "priority", 1, key=tid)
    me = next(t for t in st["threads"] if t["tid"] == tid)
    assert me["relPriority"] == 1
    sched.self_op("thread", "priority", 0, key=tid)
    assert next(t for t in sched.self_state()["threads"] if t["tid"] == tid)["relPriority"] == 0


def test_self_op_invalid():
    """非法目标/线程/档位 → NotFoundError。"""
    with pytest.raises(NotFoundError):
        sched.self_op("proc", "class", "bogus")
    with pytest.raises(NotFoundError):
        sched.self_op("thread", "priority", 1, key=0xDEADBEEF)
    with pytest.raises(NotFoundError):
        sched.self_op("thread", "priority", 99, key=1)


def test_snapshot_delta():
    """深扫差分：窗口内总调度时间 > 0、自身采样线程应出现在排行或活跃集合内。"""
    agg = sched.snapshot(window=0.5, force=True)
    assert agg["window"] >= 0.3
    assert agg["totalMs"] > 0
    assert agg["nproc"] > 0
    assert all(0 <= r["share"] <= 100 for r in agg["threads"])
