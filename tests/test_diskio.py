# -*- coding: utf-8 -*-
"""Physical drives core tests (MOS 5.4). Cheap runs only: cached drive list,
one health query, one small write-semantics run."""

import pytest

from moslab.core import diskio


def test_drives_structure():
    r = diskio.drives()
    assert r["count"] >= 1
    assert len(r["items"]) == r["count"]
    d = r["items"][0]
    for key in ("index", "path", "cylinders", "tracks_per_cylinder",
                "sectors_per_track", "bytes_per_sector", "size_bytes"):
        assert key in d
    assert d["size_bytes"] > 0
    assert d["bytes_per_sector"] in (512, 4096)
    assert d["cylinders"] > 0
    assert d["path"].startswith(r"\\.\PHYSICALDRIVE")
    # non-elevation descriptor fields exist (model may come from WMI)
    assert "model" in d and "serial" in d


def test_drives_cached():
    r1 = diskio.drives()
    r2 = diskio.drives()
    assert r1["ts"] == r2["ts"]
    r3 = diskio.drives(force=True)
    assert len(r3["items"]) == len(r1["items"])


def test_health_neutral_shapes():
    r = diskio.health(0)
    kinds = ("kind", "restricted", "unsupported")
    hit = sum(1 for k in kinds if r.get(k))
    assert hit == 1   # exactly one of: real health / restricted / unsupported
    if r.get("kind") == "smart":
        assert isinstance(r["attrs"], list) and len(r["attrs"]) >= 5
        a = r["attrs"][0]
        for key in ("id", "name", "value", "worst", "raw"):
            assert key in a
    if r.get("kind") == "nvme":
        assert 0 <= r["percentage_used"] <= 255
        assert r["temperature_c"] is None or -50 < r["temperature_c"] < 150


def test_write_semantics_run():
    r = diskio.write_semantics(chunks=8, chunk_kb=64)
    modes = [m["mode"] for m in r["modes"]]
    assert modes == ["buffered", "write_through", "no_buffering", "atomic"]
    for m in r["modes"]:
        assert m["total_ms"] > 0
        assert m["bytes"] == 8 * 64 * 1024
    assert r["modes"][3]["finalize_ms"] > 0   # atomic carries flush+replace cost


def test_write_semantics_params():
    with pytest.raises(Exception):
        diskio.write_semantics(chunks=1)
    with pytest.raises(Exception):
        diskio.write_semantics(chunks=8, chunk_kb=13)
    with pytest.raises(Exception):
        diskio.write_semantics(chunks=8, chunk_kb=63)
