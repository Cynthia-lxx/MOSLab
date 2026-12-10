# -*- coding: utf-8 -*-
"""sharedmem core tests: named section lifecycle, cross-process peer evidence,
file-backed mapping, and the wsview-reuse views (modules compare / I&D)."""
import os
import sys
import time

import pytest

sys.path.insert(0, ".")
from moslab.core import sharedmem as sm
from moslab.core.errors import MoslabError

SEC = "MOSLab_SM_test"


@pytest.fixture(autouse=True)
def _cleanup():
    yield
    for name in list(sm._sections):
        try:
            sm.section_close(name)
        except MoslabError:
            pass
    try:
        sm.file_close()
    except MoslabError:
        pass


def test_section_lifecycle_and_text_roundtrip():
    r = sm.section_create(SEC, 8)
    assert r["size_pages"] == 8 and r["size"] == 8 * 4096
    assert r["pid"] == os.getpid()
    with pytest.raises(MoslabError) as ei:
        sm.section_create(SEC, 8)
    assert ei.value.code == "sm_exists"
    sm.section_write(SEC, "hello lab", touch=True)
    info = sm.section_info(SEC)
    assert info["text"] == "hello lab"
    assert info["pages_touched"] == 8          # header + 7 data pages faulted in
    assert info["pages_valid"] == 8
    assert info["max_share"] >= 1
    c = sm.section_close(SEC)
    assert c["closed"] is True
    with pytest.raises(MoslabError):
        sm.section_info(SEC)


def test_section_validation():
    with pytest.raises(MoslabError) as ei:
        sm.section_create("", 8)
    assert ei.value.code == "sm_bad_name"
    with pytest.raises(MoslabError) as ei2:
        sm.section_write("no-such-section", "x")
    assert ei2.value.code == "sm_not_found"


def test_peer_cross_process_evidence():
    sm.section_create(SEC, 8)
    sm.section_write(SEC, "data for the peer", touch=True)
    st = sm.peer_start(SEC)
    assert st["pid"] is None or not st["alive"]
    # peer needs a moment to boot and beat
    deadline = time.time() + 10
    peer = None
    while time.time() < deadline:
        peer = sm.section_info(SEC)["peer"]
        if peer["alive"] and peer["wsex_valid"]:
            break
        time.sleep(0.3)
    assert peer["alive"], f"peer must be alive: {peer}"
    assert peer["pid"] and peer["pid"] != os.getpid()
    assert peer["wsex_valid"] == 1             # peer sees the page resident
    assert peer["wsex_share"] >= 1             # shared-page evidence
    # cross-process visibility both ways: parent writes, peer reads via slots?
    # (the protocol carries identity only; content check happens via the section)
    assert sm.section_info(SEC)["text"] == "data for the peer"
    r = sm.peer_stop(SEC)
    assert r["stopped"] is True
    assert sm.section_info(SEC)["peer"]["alive"] is False


def test_peer_start_requires_section():
    with pytest.raises(MoslabError) as ei:
        sm.peer_start("no-such-section")
    assert ei.value.code == "sm_not_found"


def test_file_mapping_roundtrip():
    path = os.path.join(os.path.dirname(__file__), "..", ".codebuddy", "tmp", "test_mapped.bin")
    r = sm.file_map(path, 1.0)
    try:
        assert r["size"] == 1048576
        assert r["mapped_name"], "file-backed regions must carry a mapped name"
        assert r["path"].lower().endswith("test_mapped.bin")
        sm.file_write("mapped content 42")
        st = sm.file_state()
        assert st["text"] == "mapped content 42"
        assert st["pages_valid"] >= 1
    finally:
        sm.file_close()
    with pytest.raises(MoslabError):
        sm.file_state()
    os.unlink(path)


def test_idd_classification():
    r = sm.idd(os.getpid(), refresh=True)
    assert r["pid"] == os.getpid()
    assert r["modules"], "self process must have image modules"
    py = next((m for m in r["modules"] if "python" in m["name"].lower()), None)
    assert py, "python image expected among modules"
    assert py["exec"] > 0                      # .text-like pages found
    assert py["shared"] + py["private"] > 0
    for m in r["modules"]:
        assert m["exec"] <= m["pages"]


def test_modules_compare_self():
    r = sm.modules_compare([os.getpid()])
    assert r["scans"][0]["ok"] is True
    assert r["scans"][0]["pid"] == os.getpid()
    assert r["modules"]
    row = r["modules"][0]
    assert "module" in row and "procs" in row
    bad = sm.modules_compare([0])              # pid 0: inaccessible
    assert bad["scans"][0]["ok"] is False
