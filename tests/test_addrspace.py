# -*- coding: utf-8 -*-
"""Address Space core/api tests (read-only paths only; no specific third-party processes required)."""
import os
import sys
import time

import pytest

sys.path.insert(0, ".")
from moslab.core import addrspace as AS
from moslab.core.errors import MoslabError


def test_list_processes_contains_self():
    r = AS.list_processes()
    assert r["self"] == os.getpid()
    me = [p for p in r["items"] if p["pid"] == os.getpid()]
    assert me and me[0]["name"], "self process should be listed with a name"


def test_file_description_known_dll():
    p = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "kernel32.dll")
    assert AS._file_description(p), "kernel32.dll must carry a FileDescription"


def test_file_description_missing_file():
    assert AS._file_description(r"C:\no\such\file.exe") == ""


def test_list_processes_desc_flow():
    r1 = AS.list_processes()
    assert all("desc" in it for it in r1["items"])
    assert r1["desc_ready"] in (True, False)
    # desc_ready should become True once the background fill completes (first full process set covered)
    deadline = time.time() + 20
    r = r1
    while time.time() < deadline and not r["desc_ready"]:
        time.sleep(0.3)
        r = AS.list_processes()
    assert r["desc_ready"], "background desc fill should finish"
    me = next(it for it in r["items"] if it["pid"] == os.getpid())
    assert isinstance(me["desc"], str)


def test_summary_self():
    s = AS.summary(os.getpid())
    assert s["pid"] == os.getpid() and s["self"] is True
    assert 0 <= s["memory_load"] <= 100
    assert s["regions_total"] > 100          # any python process has many regions
    assert s["modules"] > 3                  # python.exe + kernel32 and others
    assert "commit" in s["by_state"] and "private" in s["by_type"]
    assert s["total_phys"].endswith(("GB", "MB"))


def test_regions_self_commits_only():
    r = AS.regions(os.getpid(), limit=500)
    assert r["total"] > 100 and len(r["items"]) == min(500, r["total"])
    assert all(row["state"] == "commit" for row in r["items"])
    img = [row for row in r["items"] if row["type"] == "image" and row["module"]]
    assert img, "image regions should carry module names"
    # readability flags match the protection attributes
    for row in img[:10]:
        assert row["readable"] is True


def test_regions_paging():
    a = AS.regions(os.getpid(), limit=10, offset=0)
    b = AS.regions(os.getpid(), limit=10, offset=10)
    bases_a = [x["base"] for x in a["items"]]
    bases_b = [x["base"] for x in b["items"]]
    assert not set(bases_a) & set(bases_b), "pages must not overlap"


def test_regions_reserve_too():
    r = AS.regions(os.getpid(), limit=2000, commit_only=False)
    states = {row["state"] for row in r["items"]}
    assert "reserve" in states or "free" in states, "full walk should see reserve/free"


def test_hex_preview_own_memory():
    marker = b"MOSLAB_AS_MARKER_0123456789"
    addr = id(marker)   # CPython: object address (data follows the object header; 64 bytes covers it)
    d = AS.hex_preview(os.getpid(), addr, 64)
    assert d["len"] == 64 and "MOSLAB" in d["ascii"]
    assert d["addr"].startswith("0x")


def test_hex_preview_caps_length():
    addr = id(b"x" * 64)
    d = AS.hex_preview(os.getpid(), addr, 10_000)   # over the cap: should be clamped to MAX_HEX
    assert d["len"] <= AS.MAX_HEX


def test_hex_preview_rejects_free_region():
    # pages near 0x10000 are mostly free/reserved and unreadable -> structured error
    with pytest.raises(MoslabError) as ei:
        AS.hex_preview(os.getpid(), 0x10000)
    assert ei.value.code == "as_not_readable"


def test_regions_bad_pid():
    with pytest.raises(MoslabError):
        AS.regions(4_000_000, limit=10)


def test_locate_module_region():
    # pick an address near a module region base; locate should hit that region and module
    r = AS.regions(os.getpid(), limit=2000)
    row = next((x for x in r["items"] if x["module"] and x["module_base"]), None)
    assert row, "self process should have module-backed regions"
    base = int(row["module_base"], 16)
    loc = AS.locate(os.getpid(), base + 0x10)
    assert loc["found"] and loc["module"], "module base must resolve into a module"
    assert loc["module"]["name"] == row["module"]
    assert loc["module"]["offset"] == 0x10
    assert loc["region_offset"] >= 0x10


def test_locate_unmapped_low_address():
    # around 0x10000 is usually free/unmapped: expect found=False rather than an error
    loc = AS.locate(os.getpid(), 0x10000)
    assert loc["found"] is False or loc["region"]["state"] != "commit"


def test_module_info_and_file_whitelist():
    r = AS.regions(os.getpid(), limit=2000)
    row = next((x for x in r["items"] if x["module"] and x["module_base"]), None)
    base = int(row["module_base"], 16)
    info = AS.module_info(os.getpid(), base)
    assert info["name"] == row["module"] and info["path"].lower().endswith(".dll")
    assert info["file"] and info["file"]["size"] > 0
    # whitelist: a non-module base must be rejected
    from moslab.core.errors import MoslabError
    try:
        AS.module_info(os.getpid(), 0x10000)
        raise AssertionError("non-module base must be rejected")
    except MoslabError as e:
        assert e.code == "as_no_module"


def test_no_write_primitives_in_module():
    src = open(AS.__file__, "r", encoding="utf-8").read()
    # only check actual call sites (mentioning the banned list in docstrings is fine)
    for banned in ("WriteProcessMemory", "VirtualAllocEx", "VirtualProtectEx",
                   "CreateRemoteThread", "VirtualFreeEx"):
        assert f".{banned}" not in src, f"read-only module must not call {banned}"
