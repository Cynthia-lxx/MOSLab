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
    # drive letters mapped onto this disk (may be empty for raw disks)
    assert "volumes" in d and isinstance(d["volumes"], list)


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
    if r.get("kind") in ("smart", "nvme"):
        assert r.get("status") in ("good", "caution", "bad", "unknown")
        assert isinstance(r.get("reasons"), list)
    if r.get("kind") == "smart":
        assert isinstance(r["attrs"], list) and len(r["attrs"]) >= 5
        a = r["attrs"][0]
        for key in ("id", "name", "value", "worst", "raw"):
            assert key in a
        assert r["temperature_c"] is None or 0 < r["temperature_c"] < 100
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


def test_write_bench_params():
    with pytest.raises(Exception):
        diskio.write_bench(block_kb=3)
    with pytest.raises(Exception):
        diskio.write_bench(queue=64)
    with pytest.raises(Exception):
        diskio.write_bench(threads=99)
    with pytest.raises(Exception):
        diskio.write_bench(duration=99)
    with pytest.raises(Exception):
        diskio.write_bench(runs=9)
    with pytest.raises(Exception):
        diskio.write_bench(size_mib=8)
    with pytest.raises(Exception):
        diskio.write_bench(pattern="fill")


def test_write_bench_run():
    r = diskio.write_bench(block_kb=1024, queue=2, threads=1,
                           duration=1, runs=1, size_mib=64)
    assert r["best_mib_s"] > 0
    assert r["bytes"] > 0
    assert r["min_latency_us"] > 0
    assert r["block_kb"] == 1024 and r["queue"] == 2 and r["threads"] == 1


def test_drives_descriptor_failure_degrades(monkeypatch):
    # admin-only path: a drive that rejects STORAGE_QUERY_PROPERTY even on a
    # readable handle (USB enclosures do this) must fall back to the WMI row
    # instead of failing the whole enumeration (the HTTP 500 regression)
    def boom(h):
        raise OSError(1)
    monkeypatch.setattr(diskio, "_descriptor", boom)
    monkeypatch.setattr(diskio, "_DRV_CACHE", None)
    r = diskio.drives(force=True)
    assert r["count"] >= 1
    for item in r["items"]:
        assert "cylinders" in item
        assert item["desc_restricted"] is True   # fell back to the WMI row
    monkeypatch.setattr(diskio, "_DRV_CACHE", None)


def test_health_descriptor_failure_neutral(monkeypatch):
    # same dead end on the health route: neutral shape, never an OSError leak
    def boom(h):
        raise OSError(1)
    monkeypatch.setattr(diskio, "_descriptor", boom)
    r = diskio.health(0)
    assert isinstance(r, dict)
    assert r.get("unsupported") or r.get("restricted") or "kind" in r


# ---------------- CDI-style judgment, temperature, SAT fallback, volumes

def _attr(aid, value, raw=0, worst=100, name="x"):
    return {"id": aid, "name": name, "value": value, "worst": worst, "raw": raw}


def test_judge_smart_rules():
    # healthy HDD, thresholds cover the attributes
    attrs = [_attr(0x05, 100), _attr(0xC5, 100), _attr(0x09, 80, raw=12345)]
    thr = {0x05: 1, 0xC5: 1, 0x09: 0}
    status, reasons = diskio._judge_smart(attrs, thr, is_ssd=False)
    assert status == "good" and reasons == []
    # pending sectors (raw low word) against the threshold -> caution
    attrs[1]["raw"] = 3
    status, reasons = diskio._judge_smart(attrs, thr, False)
    assert status == "caution"
    r = next(x for x in reasons if x["kind"] == "sectors")
    assert r["count"] == 3
    # generic attribute below its threshold -> bad
    attrs[0] = _attr(0x0A, 40)          # spin retry count below threshold
    thr[0x0A] = 60
    status, reasons = diskio._judge_smart(attrs, thr, False)
    assert status == "bad"
    assert any(x["kind"] == "attr_below_threshold" for x in reasons)


def test_judge_smart_unknown_without_thresholds():
    # a HDD whose threshold sector is unreadable degrades to unknown
    attrs = [_attr(0x05, 100), _attr(0xC5, 100)]
    status, reasons = diskio._judge_smart(attrs, {}, is_ssd=False)
    assert status == "unknown"
    assert any(x["kind"] == "thresholds_missing" for x in reasons)


def test_judge_smart_ssd_life():
    ssd = [_attr(0xE7, 95, name="SSD Life Left")]
    assert diskio._judge_smart(ssd, {}, True)[0] == "good"
    ssd[0]["value"] = 9
    status, reasons = diskio._judge_smart(ssd, {}, True)
    assert status == "caution"
    assert reasons[0]["kind"] == "life_low" and reasons[0]["life"] == 9
    ssd[0]["value"] = 0
    status, reasons = diskio._judge_smart(ssd, {}, True)
    assert status == "bad"
    assert reasons[0]["kind"] == "life_zero"


def test_judge_nvme_rules():
    base = {"critical_warning": 0, "available_spare_pct": 100,
            "available_spare_threshold": 10, "percentage_used": 5}
    assert diskio._judge_nvme(base) == ("good", [])
    assert diskio._judge_nvme({**base, "critical_warning": 0x4})[0] == "bad"
    status, reasons = diskio._judge_nvme({**base, "available_spare_pct": 5})
    assert status == "bad" and reasons[0]["kind"] == "spare_below_threshold"
    status, reasons = diskio._judge_nvme({**base, "available_spare_pct": 10})
    assert status == "caution" and reasons[0]["kind"] == "spare_at_threshold"
    status, reasons = diskio._judge_nvme({**base, "percentage_used": 95})
    assert status == "caution" and reasons[0]["kind"] == "life_low"
    assert reasons[0]["life"] == 5


def test_smart_temperature_words():
    assert diskio._smart_temperature([_attr(0xC2, 65, raw=33)]) == 33
    assert diskio._smart_temperature([_attr(0xBE, 65, raw=41)]) == 41
    # implausible word -> no reading
    assert diskio._smart_temperature([_attr(0xC2, 65, raw=0xFFFF)]) is None
    assert diskio._smart_temperature([]) is None


def test_smart_sector_sat_fallback(monkeypatch):
    # RCV dead (USB bridge): the SAT pass-through must serve the sector
    def rcv_fail(h, features):
        raise OSError(1)
    seen = {}
    def sat_ok(h, features):
        seen["features"] = features
        sector = bytearray(512)
        sector[0:2] = (0xA5).to_bytes(2, "little")
        sector[2] = 0x05       # attribute id at entry 0
        sector[5] = 100        # value
        sector[6] = 90         # worst
        sector[7:15] = (7).to_bytes(8, "little")
        return bytes(sector)
    monkeypatch.setattr(diskio, "_smart_rcv_sector", rcv_fail)
    monkeypatch.setattr(diskio, "_sat_ata_in", sat_ok)
    r = diskio._smart_attrs(object())
    assert seen["features"] == 0xDA
    assert len(r["attrs"]) == 1 and r["attrs"][0]["id"] == 0x05
    assert r["attrs"][0]["value"] == 100 and r["attrs"][0]["raw"] == 7


def test_sat_cdb_width_fallback(monkeypatch):
    # some bridges implement only one of the two CDB widths: (12) fails ->
    # (16) must serve the sector with the same register payload
    seen = {}
    def cdb16_ok(h, cdb):
        seen["cdb16"] = bytes(cdb).hex()
        return b"\xa5\x00" + b"\x00" * 510
    calls = {"n": 0}
    def router(h, cdb):
        calls["n"] += 1
        if len(cdb) == 12:
            seen["cdb12"] = bytes(cdb).hex()
            raise OSError(1)
        return cdb16_ok(h, cdb)
    monkeypatch.setattr(diskio, "_sat_cdb", router)
    sector = diskio._sat_ata_in(object(), 0xDA)
    assert sector[0:2] == b"\xa5\x00"
    assert seen["cdb12"][:4] == "a109" and seen["cdb12"][6:8] == "da"
    assert seen["cdb16"][:4] == "8508" and seen["cdb16"][8:10] == "da"
    assert calls["n"] == 2


def _make_identify(model=b"WDC TEST DRIVE    ", rotation=0x0001):
    sec = bytearray(512)
    def putw(i, v):
        sec[2 * i:2 * i + 2] = v.to_bytes(2, "little")
    def putstr(i0, s):
        assert len(s) % 2 == 0
        for k, i in enumerate(range(i0, i0 + len(s) // 2)):
            putw(i, (s[2 * k] << 8) | s[2 * k + 1])
    putstr(27, model)
    putstr(10, b"SER123ABC         ")
    putstr(23, b"FW01.02 ")
    putw(60, 0xFFFF); putw(61, 0x0F)
    putw(82, 0x0001); putw(83, 0x0008)
    putw(85, 0x0061); putw(86, 0x0008)
    putw(217, rotation)
    return bytes(sec)


def test_sat_identify_parse(monkeypatch):
    monkeypatch.setattr(diskio, "_sat_ata_in",
                        lambda h, f, **kw: _make_identify())
    ident = diskio._sat_identify(object())
    assert ident["model"] == "WDC TEST DRIVE"
    assert ident["serial"] == "SER123ABC" and ident["firmware"] == "FW01.02"
    assert ident["capacity_bytes"] == (0xFFFF | 0x0F << 16) * 512
    assert ident["is_ssd"] is True and ident["rotation_rpm"] is None
    assert ident["features"]["smart_enabled"] and ident["features"]["apm_enabled"]


def test_sat_identify_hdd_rotation(monkeypatch):
    sec = _make_identify(model=b"ST1000DM001-9YN1", rotation=7200)
    sec = bytearray(sec)
    sec[200:204] = (0x3D27).to_bytes(2, "little") + (0x01DE).to_bytes(2, "little")
    monkeypatch.setattr(diskio, "_sat_ata_in", lambda h, f, **kw: bytes(sec))
    ident = diskio._sat_identify(object())
    assert ident["is_ssd"] is False and ident["rotation_rpm"] == 7200
    assert ident["capacity_bytes"] == (0x3D27 | 0x01DE << 16) * 512


def test_smart_health_payload(monkeypatch):
    # full SMART page payload: thresholds + is_ssd + identify + host totals
    def attrs_ok(h):
        return {"attrs": [
            {"id": 0x05, "name": "Reallocated Sectors", "value": 100,
             "worst": 100, "raw": 0},
            {"id": 0x09, "name": "Power-On Hours", "value": 80,
             "worst": 60, "raw": 12345},
            {"id": 0xF1, "name": "Host Writes", "value": 90,
             "worst": 90, "raw": 777777},
            {"id": 0xF2, "name": "Host Reads", "value": 90,
             "worst": 90, "raw": 111111},
        ]}
    monkeypatch.setattr(diskio, "_smart_attrs", attrs_ok)
    monkeypatch.setattr(diskio, "_smart_thresholds", lambda h: {0x05: 1})
    monkeypatch.setattr(diskio, "_sat_identify",
                        lambda h: {"model": "M", "serial": "S",
                                   "firmware": "F", "capacity_bytes": 1000,
                                   "rotation_rpm": None, "is_ssd": False,
                                   "features": {}})
    r = diskio._smart_health(object())
    assert r["kind"] == "smart" and r["is_ssd"] is False
    assert r["thresholds"] == {0x05: 1}
    assert r["identify"]["model"] == "M"
    assert r["host_writes_lba"] == 777777
    assert r["host_reads_lba"] == 111111
    assert r["temperature_c"] is None


def test_volume_map_shape():
    m = diskio._volume_map()
    assert isinstance(m, dict)
    for k, letters in m.items():
        assert isinstance(k, int)
        assert letters and all(x.endswith(":") for x in letters)
