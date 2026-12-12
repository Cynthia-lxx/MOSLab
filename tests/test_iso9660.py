# -*- coding: utf-8 -*-
"""Tests for the ISO 9660 parser (fatsim ISO section): a minimal synthetic
image built by hand (PVD + root directory + one file + one nested directory),
the parser's field dissection, the ls endpoint path, and the error paths."""
import struct

import pytest

from moslab.core import iso9660
from moslab.core.errors import MoslabError

SECTOR = 2048
TOTAL_SECTORS = 24
ROOT_LBN = 17
DIR1_LBN = 19
NESTED_LBN = 20
FILE_LBN = 21


def _record(name: bytes, lbn: int, size: int, is_dir: bool) -> bytes:
    flags = 0x02 if is_dir else 0x00
    rlen = 33 + len(name) + (1 - len(name) % 2)
    rec = bytearray(rlen)
    rec[0] = rlen
    rec[1] = 0
    struct.pack_into("<I", rec, 2, lbn)
    struct.pack_into(">I", rec, 6, lbn)
    struct.pack_into("<I", rec, 10, size)
    struct.pack_into(">I", rec, 14, size)
    rec[18:25] = bytes([124, 12, 25, 10, 30, 0, 0x50])  # 2024-12-25 10:30:00, tz +8h in 15-min units
    rec[25] = flags
    rec[26] = 0
    rec[27] = 0
    struct.pack_into("<H", rec, 28, 1)
    rec[32] = len(name)
    rec[33:33 + len(name)] = name
    return bytes(rec)


def _make_iso(tmp_path):
    img = bytearray(TOTAL_SECTORS * SECTOR)

    def put(lbn, data):
        img[lbn * SECTOR:(lbn + 1) * SECTOR] = data

    # PVD at sector 16
    pvd = bytearray(SECTOR)
    pvd[0] = 1
    pvd[1:6] = b"CD001"
    pvd[6] = 1
    pvd[8:40] = b"MOSLAB".ljust(32)
    pvd[40:72] = b"SYNTHETIC_ISO".ljust(32)
    struct.pack_into("<I", pvd, 80, TOTAL_SECTORS)
    struct.pack_into(">I", pvd, 84, TOTAL_SECTORS)
    struct.pack_into("<H", pvd, 120, 1)
    struct.pack_into("<H", pvd, 124, 1)
    struct.pack_into("<H", pvd, 128, SECTOR)
    struct.pack_into(">H", pvd, 130, SECTOR)
    struct.pack_into("<I", pvd, 132, SECTOR)
    struct.pack_into(">I", pvd, 136, SECTOR)
    struct.pack_into("<I", pvd, 140, 18)   # type-L path table
    struct.pack_into(">I", pvd, 148, 18)   # type-M path table
    pvd[156:190] = _record(b"\x00", ROOT_LBN, SECTOR, True)
    pvd[318:326] = b"moslab".ljust(128 - 120)[:128]
    put(16, bytes(pvd))

    # root directory: . / .. / HELLO.TXT;1 / DIR1
    root = bytearray(SECTOR)
    recs = [
        _record(b"\x00", ROOT_LBN, SECTOR, True),
        _record(b"\x01", ROOT_LBN, SECTOR, True),
        _record(b"HELLO.TXT;1", FILE_LBN, 11, False),
        _record(b"DIR1", DIR1_LBN, SECTOR, True),
    ]
    off = 0
    for r in recs:
        if off + len(r) > SECTOR:
            break
        root[off:off + len(r)] = r
        off += len(r)
    put(ROOT_LBN, bytes(root))

    # DIR1: . / .. / NESTED.TXT;1
    sub = bytearray(SECTOR)
    recs = [
        _record(b"\x00", DIR1_LBN, SECTOR, True),
        _record(b"\x01", ROOT_LBN, SECTOR, True),
        _record(b"NESTED.TXT;1", NESTED_LBN, 5, False),
    ]
    off = 0
    for r in recs:
        sub[off:off + len(r)] = r
        off += len(r)
    put(DIR1_LBN, bytes(sub))

    put(FILE_LBN, b"hello world".ljust(SECTOR))
    put(NESTED_LBN, b"mosla".ljust(SECTOR))

    path = tmp_path / "synthetic.iso"
    path.write_bytes(bytes(img))
    return path


def test_parse_pvd_fields(tmp_path):
    p = _make_iso(tmp_path)
    out = iso9660.parse(str(p))
    fields = {f["name"]: f for f in out["pvd"]["fields"]}
    assert fields["Standard ID"]["tip"].startswith("'CD001'")
    assert "24 logical blocks" in fields["Volume Space Size (LE)"]["tip"]
    assert "2048 bytes per block" in fields["Logical Block Size (LE)"]["tip"]
    assert out["block"] == SECTOR
    assert out["rootLbn"] == ROOT_LBN
    assert len(out["pvd"]["hexBytes"]) == 192


def test_parse_root_entries(tmp_path):
    p = _make_iso(tmp_path)
    out = iso9660.parse(str(p))
    names = [e["name"] for e in out["root"]]
    assert names == [".", "..", "HELLO.TXT", "DIR1"]
    hello = out["root"][2]
    assert hello["lbn"] == FILE_LBN and hello["size"] == 11 and not hello["isDir"]
    assert hello["date"]["year"] == 2024 and hello["date"]["tz"] == 32
    assert len(hello["recBytes"]) == 33 + 11    # even total: no padding byte


def test_ls_nested_directory(tmp_path):
    p = _make_iso(tmp_path)
    iso9660.parse(str(p))
    out = iso9660.ls(str(p), DIR1_LBN)
    names = [e["name"] for e in out["entries"]]
    assert names == [".", "..", "NESTED.TXT"]
    assert out["entries"][2]["lbn"] == NESTED_LBN


def test_reject_non_iso_suffix(tmp_path):
    p = tmp_path / "image.bin"
    p.write_bytes(b"\x00" * SECTOR)
    with pytest.raises(MoslabError):
        iso9660.parse(str(p))


def test_reject_bad_signature(tmp_path):
    p = tmp_path / "fake.iso"
    img = bytearray(SECTOR * 17)
    p.write_bytes(bytes(img))
    with pytest.raises(MoslabError):
        iso9660.parse(str(p))
