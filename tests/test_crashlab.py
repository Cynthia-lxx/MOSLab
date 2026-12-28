# -*- coding: utf-8 -*-
"""Crash Lab core logic: dump-type mapping, pool-tag buffer parsing, NMF arg validation.

The pool-tag parser runs against synthetic buffers for both header variants
(pre-26H1 4-byte header and the 26H1-era 8-byte padded header, x64 stride 40)
so the layout detection is pinned without needing kernel access.
"""
import struct

import pytest

from moslab.core import crashdump, nmfwrap
from moslab.core.errors import MoslabError


# ---- dump type mapping ----

def test_dump_type_name_mapping():
    assert crashdump.dump_type_name(7, None) == "automatic"
    assert crashdump.dump_type_name(1, None) == "complete"
    assert crashdump.dump_type_name(1, 1) == "active"
    assert crashdump.dump_type_name(2, None) == "kernel"
    assert crashdump.dump_type_name(3, None) == "small"
    assert crashdump.dump_type_name(0, None) == "none"
    assert crashdump.dump_type_name(None, None) == "unknown"
    assert crashdump.dump_type_name(9, None).startswith("other(")


def test_set_dump_type_rejects_unknown_kind():
    with pytest.raises(MoslabError) as ei:
        crashdump.set_dump_type("bogus")
    assert ei.value.code == "bad_dump_kind"


# ---- pool tag parsing (synthetic buffers, both header variants) ----

def _pool_buffer(start_header: int, rows) -> bytes:
    """rows: list of (tag4bytes, paged_used, nonpaged_used)."""
    stride = 40
    entries = bytearray()
    for tag, pu, nu in rows:
        e = bytearray(stride)
        e[0:4] = tag
        struct.pack_into("<I", e, 4, 1)       # PagedAllocs
        struct.pack_into("<Q", e, 16, pu)     # PagedUsed
        struct.pack_into("<I", e, 24, 1)      # NonPagedAllocs
        struct.pack_into("<Q", e, 32, nu)     # NonPagedUsed
        entries += e
    return bytes(struct.pack("<II", len(rows), 0) if start_header == 8
                 else struct.pack("<I", len(rows))) + bytes(entries)


@pytest.mark.parametrize("start_header", [4, 8])
def test_pool_tag_parse_header_variants(start_header):
    rows = [
        (b"Leak", 1048576, 5242880),
        (b"MmSt", 4096, 2048),
        (b"RTLF", 0, 99),
    ]
    data = _pool_buffer(start_header, rows)
    parsed = crashdump._parse_pool_tags(data)
    assert len(parsed) == 3
    by_tag = {r["tag"]: r for r in parsed}
    assert by_tag["Leak"]["paged_used"] == 1048576
    assert by_tag["Leak"]["nonpaged_used"] == 5242880
    assert by_tag["MmSt"]["paged_used"] == 4096


def test_pool_tag_parse_rejects_garbage():
    with pytest.raises(MoslabError) as ei:
        crashdump._parse_pool_tags(struct.pack("<I", 3) + b"\x00" * 400)
    assert ei.value.code == "pool_layout_unknown"


# ---- NMF wrapper validation ----

def test_nmf_leak_rejects_bad_kind():
    with pytest.raises(MoslabError) as ei:
        nmfwrap.start_leak(9, "1000", 10)
    assert ei.value.code == "bad_leak_kind"


def test_nmf_leak_rejects_bad_rate():
    with pytest.raises(MoslabError) as ei:
        nmfwrap.start_leak(1, "1e3x", 10)
    assert ei.value.code == "bad_rate"


def test_nmf_leak_missing_exe(monkeypatch):
    """A valid request without the tool present fails with nmf_missing; the
    test monkeypatches the exe lookup away so no real process can start."""
    monkeypatch.setattr(nmfwrap, "_find_exe", lambda: None)
    with pytest.raises(MoslabError) as ei:
        nmfwrap.start_leak(1, "500m", 10)
    assert ei.value.code == "nmf_missing"


def test_nmf_crash_type_whitelist():
    with pytest.raises(MoslabError) as ei:
        nmfwrap.run_crash(0x99)
    assert ei.value.code == "bad_crash_type"


def test_nmf_hang_type_whitelist():
    with pytest.raises(MoslabError) as ei:
        nmfwrap.run_hang(7)
    assert ei.value.code == "bad_hang_type"


# ---- mosfault (own driver channel; validation paths only, nothing executes) ----

def test_mosfault_state_shape():
    """state() works unelevated and without the driver loaded."""
    from moslab.core import mosfault
    s = mosfault.state()
    assert set(s) >= {"sys_found", "testsigning", "service", "device"}
    assert isinstance(s["testsigning"], bool)
    assert s["device"] in (True, False)


def test_mosfault_crash_type_whitelist():
    from moslab.core import mosfault
    with pytest.raises(MoslabError) as ei:
        mosfault.crash_builtin(99)
    assert ei.value.code == "bad_crash_type"


def test_mosfault_hang_type_whitelist():
    from moslab.core import mosfault
    with pytest.raises(MoslabError) as ei:
        mosfault.hang(7)
    assert ei.value.code == "bad_hang_type"


def test_mosfault_leak_needs_device():
    """Without the driver loaded the only failure is the device being absent —
    no code path here can start a real leak (incident-nmf-leak.md guard)."""
    from moslab.core import mosfault
    with pytest.raises(MoslabError) as ei:
        mosfault.leak_start(1, 64, 10)
    assert ei.value.code == "device_open_failed"


def test_mosfault_crash_code_whitelist():
    from moslab.core import mosfault
    with pytest.raises(MoslabError) as ei:
        mosfault.crash_code(0)
    assert ei.value.code == "bad_crash_type"
    with pytest.raises(MoslabError) as ei:
        mosfault.crash_code(0x10000)
    assert ei.value.code == "bad_crash_type"


def test_nmf_rate_guard_applies_to_real_tool():
    """nmfwrap.start_leak rate validation runs BEFORE any process spawn
    (the guard that was missing in the incident)."""
    with pytest.raises(MoslabError) as ei:
        nmfwrap.start_leak(1, "", 10)
    assert ei.value.code == "bad_rate"
