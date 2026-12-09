# -*- coding: utf-8 -*-
"""Processes module core/api tests (read-only paths only)."""
import os
import sys

import pytest

sys.path.insert(0, ".")
from moslab.core import procs as PC
from moslab.core.errors import NotFoundError


def test_snapshot_contains_self():
    r = PC.snapshot()
    assert r["self"] == os.getpid()
    me = next(p for p in r["items"] if p["pid"] == os.getpid())
    assert me["name"] == "python.exe"
    assert me["threadsCount"] >= 1
    assert me["ppid"] > 0
    assert me["workingSet"] > 1024 * 1024        # at least MB scale
    assert me["kernelTime"] >= 0 and me["userTime"] >= 0


def test_snapshot_tree_integrity():
    """PIDs all unique; orphan ratio should be small (a few allowed when parents exit first)."""
    r = PC.snapshot()
    pids = [it["pid"] for it in r["items"]]
    assert len(pids) == len(set(pids)), "pid must be unique"
    pset = set(pids)
    orphans = [it for it in r["items"] if it["ppid"] not in pset and it["ppid"] != 0]
    assert len(orphans) <= len(r["items"]) * 0.2


def test_threads_self():
    d = PC.threads(os.getpid())
    assert d["pid"] == os.getpid() and d["name"] == "python.exe"
    assert len(d["threads"]) >= 1
    th = d["threads"][0]
    assert th["tid"] > 0
    assert 0 <= th["state"] <= 7
    assert th["priority"] > 0 and th["basePriority"] > 0
    assert th["startAddress"].startswith("0x")
    # on this Win11 machine SPI masks start addresses -> recovered via NtQueryInformationThread
    assert int(th["startAddress"], 16) != 0, "start address must be recovered"


def test_threads_module_attribution():
    d = PC.threads(os.getpid())
    mods = {th.get("module") for th in d["threads"]}
    assert "python.exe" in mods or "ntdll.dll" in mods
    for th in d["threads"]:
        if th.get("module"):
            assert th["offset"].startswith("0x")


def test_threads_missing_pid():
    with pytest.raises(NotFoundError):
        PC.threads(-1)
