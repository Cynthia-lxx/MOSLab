# -*- coding: utf-8 -*-
"""Pool-tag observatory: parsing, delta and baseline logic (synthetic buffers
only — no real pool queries, no real leak runs in the test path)."""
from __future__ import annotations

import struct

import pytest

from moslab.core import crashdump, pooltags
from moslab.core.errors import MoslabError


def _entry(tag: bytes, pa, pf, pu, na, nf, nu) -> bytes:
    e = bytearray(40)
    e[0:4] = tag
    struct.pack_into("<I", e, 4, pa)
    struct.pack_into("<I", e, 8, pf)
    struct.pack_into("<Q", e, 16, pu)
    struct.pack_into("<I", e, 24, na)
    struct.pack_into("<I", e, 28, nf)
    struct.pack_into("<Q", e, 32, nu)
    return bytes(e)


def _buffer(rows, start_header=4):
    entries = b"".join(_entry(*r) for r in rows)
    header = struct.pack("<II", len(rows), 0) if start_header == 8 \
        else struct.pack("<I", len(rows))
    return header + entries


ROWS = [
    (b"Leak", 100, 20, 1 << 20, 5, 1, 5242880),
    (b"MmSt", 900, 800, 4096, 10, 9, 2048),
    (b"RTLF", 1, 0, 0, 0, 0, 99),
]


@pytest.mark.parametrize("start_header", [4, 8])
def test_full_parse_fields(start_header):
    parsed = crashdump._parse_pool_tags(_buffer(ROWS, start_header))
    by_tag = {r["tag"]: r for r in parsed}
    leak = by_tag["Leak"]
    assert leak["paged_allocs"] == 100
    assert leak["paged_frees"] == 20
    assert leak["paged_used"] == 1 << 20
    assert leak["nonpaged_allocs"] == 5
    assert leak["nonpaged_frees"] == 1
    assert leak["nonpaged_used"] == 5242880


def test_rows_sorted_by_total_used():
    data = crashdump._parse_pool_tags(_buffer(ROWS))
    data.sort(key=lambda r: -(r["paged_used"] + r["nonpaged_used"]))
    assert data[0]["tag"] == "Leak"      # 6 MiB total beats the rest
    assert data[-1]["tag"] == "RTLF"


def test_delta_basic_and_new_gone():
    base = crashdump._parse_pool_tags(_buffer(ROWS))
    now_rows = [
        (b"Leak", 160, 20, (1 << 20) + 65536, 5, 1, 5242880 + 32768),  # grew
        (b"MmSt", 900, 900, 0, 10, 10, 0),                              # released
        (b"NewT", 3, 0, 4096, 1, 0, 2048),                              # new tag
    ]
    now = crashdump._parse_pool_tags(_buffer(now_rows))
    d = pooltags.delta(base, now)
    assert d["Leak"]["paged_used"] == 65536
    assert d["Leak"]["paged_allocs"] == 60
    assert d["MmSt"]["paged_used"] == -4096
    assert d["MmSt"]["paged_frees"] == 100
    assert d["NewT"]["paged_used"] == 4096
    assert d["RTLF"]["nonpaged_used"] == -99   # gone: released against zero


def test_delta_released_tag_gone_from_now():
    base = crashdump._parse_pool_tags(_buffer(ROWS[:1]))
    now = crashdump._parse_pool_tags(_buffer(ROWS[1:]))
    d = pooltags.delta(base, now)
    assert "Leak" in d and "Leak" not in {r["tag"] for r in now}
    assert d["Leak"]["paged_used"] == -(1 << 20)


def test_baseline_pin_clear_roundtrip(monkeypatch):
    without_leak = ROWS[1:]
    seq = [
        _buffer(ROWS),          # pre-baseline status
        _buffer(ROWS),          # baseline pinned
        _buffer(without_leak),  # Leak absent -> released delta
        _buffer(ROWS),          # Leak back -> zero delta
    ]
    calls = {"n": 0}

    def fake_full_rows():
        data = crashdump._parse_pool_tags(seq[min(calls["n"], len(seq) - 1)])
        calls["n"] += 1
        data.sort(key=lambda r: -(r["paged_used"] + r["nonpaged_used"]))
        return data

    monkeypatch.setattr(pooltags, "_full_rows", fake_full_rows)
    monkeypatch.setattr(pooltags, "_baseline", None)
    monkeypatch.setattr(pooltags, "_baseline_time", None)

    st = pooltags.status()
    assert st["baseline"] is None and st["delta"] is None
    assert st["rows"][0]["tag"] == "Leak"

    r = pooltags.set_baseline()
    assert r["count"] == 3

    st = pooltags.status()                        # Leak absent -> released delta
    assert st["baseline"]["count"] == 3
    assert st["delta"]["Leak"]["paged_used"] == -(1 << 20)

    st = pooltags.status()                        # Leak back -> positive delta
    assert st["delta"]["Leak"]["paged_used"] == 0

    r = pooltags.clear_baseline()
    assert r["cleared"] is True
    assert pooltags.status()["baseline"] is None


def test_garbage_buffer_rejected():
    with pytest.raises(MoslabError) as ei:
        crashdump._parse_pool_tags(struct.pack("<I", 3) + b"\x00" * 400)
    assert ei.value.code == "pool_layout_unknown"
