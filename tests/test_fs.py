# -*- coding: utf-8 -*-
"""fs core tests: metadata card, streams/links on real files, MFT gating,
experiment primitives (share conflict, region lock, seek-write round-trip)."""
import os

import pytest

from moslab.core import fs
from moslab.core.errors import InvalidPathError, MoslabError, NotFoundError


def _make(tmp_path, name="probe.txt", content=b"0123456789ABCDEF" * 4):
    p = tmp_path / name
    p.write_bytes(content)
    return p


def test_file_meta_file(tmp_path):
    p = _make(tmp_path)
    meta = fs.file_meta(str(p))
    assert meta["size"] == 64
    assert meta["type"]["name"] == "DISK"
    assert meta["link_count"] >= 1
    assert meta["file_index"] > 0
    assert meta["volume_serial"].startswith("0x")
    assert meta["times"]["creation"]
    assert meta["final_path"].lower().endswith("probe.txt")


def test_file_meta_dir(tmp_path):
    meta = fs.file_meta(str(tmp_path))
    assert "directory" in meta["attributes"]["flags"]


def test_file_meta_missing(tmp_path):
    with pytest.raises(NotFoundError):
        fs.file_meta(str(tmp_path / "nope.txt"))
    with pytest.raises(InvalidPathError):
        fs.file_meta("")


def test_streams(tmp_path):
    p = _make(tmp_path)
    try:
        with open(str(p) + ":ads", "w", encoding="utf-8") as f:
            f.write("alt")
        out = fs.streams(str(p))
        names = [s["name"] for s in out]
        assert "::$DATA" in names
        assert any(n.startswith(":ads:") for n in names)
        assert all(s["size"] >= 0 for s in out)
    except (MoslabError, OSError):
        pytest.skip("volume does not support named streams")


def test_hardlinks(tmp_path):
    p = _make(tmp_path)
    q = tmp_path / "probe2.txt"
    os.link(str(p), str(q))
    out = fs.hardlinks(str(p))
    assert out["count"] == 2
    joined = "\n".join(out["paths"])
    assert "probe.txt" in joined and "probe2.txt" in joined


def test_reparse_symlink(tmp_path):
    target = _make(tmp_path)
    link = tmp_path / "probe_link.txt"
    try:
        os.symlink(str(target), str(link))
    except OSError:
        pytest.skip("symlink creation not permitted for this token")
    info = fs.reparse_info(str(link))
    assert info["kind"] == "symlink"
    assert info["substitute"].endswith("probe.txt")


def test_mft_record(tmp_path):
    p = _make(tmp_path)
    r = fs.mft_record(str(p))
    if r.get("restricted"):
        assert r["reason"] == "admin" and r["file_index"] > 0
        return
    assert r["available"] and r["requested"] == r["returned"]
    assert r["fixup"]["count"] >= 1
    types = [a["type"] for a in r["attributes"]]
    assert "0x10" in types          # $STANDARD_INFORMATION always present
    assert "0x30" in types          # $FILE_NAME always present
    si = next(a for a in r["attributes"] if a["type"] == "0x10")
    assert si["resident"] and si["times"]["created"]


def test_hold_probe_release(tmp_path):
    p = _make(tmp_path)
    assert fs.probe_open(str(p), "rw")["opened"] is True
    fs.hold(str(p), "none")
    r = fs.probe_open(str(p), "rw")
    assert r["opened"] is False and r["win32"] == 32
    assert fs.probe_open(str(p), "none")["opened"] is False
    fs.release()
    assert fs.probe_open(str(p), "rw")["opened"] is True


def test_region_lock(tmp_path):
    p = _make(tmp_path)
    fs.hold(str(p), "rw")
    try:
        fs.lock_region(0, 16)
        blocked = fs.try_read(str(p), 0, 16)
        assert blocked["read"] is False and blocked["win32"] == 33
        ok = fs.try_read(str(p), 32, 8)
        assert ok["read"] is True and ok["length"] == 8
        fs.unlock_region(0, 16)
        assert fs.try_read(str(p), 0, 16)["read"] is True
        with pytest.raises(MoslabError):
            fs.lock_region(0, 16)   # double lock fails immediately
            fs.lock_region(0, 16)
    finally:
        fs.release()


def test_write_read_roundtrip(tmp_path):
    p = tmp_path / "probe.txt"
    r = fs.write_bytes(str(p), 0, "hello", truncate=True)
    assert r["written"] and r["created"] and r["size"] == 5
    r2 = fs.write_bytes(str(p), 5, "!", truncate=False)
    assert r2["size"] == 6
    out = fs.read_bytes(str(p), 0, 16)
    assert out["hex"] == b"hello!".hex()
    with pytest.raises(MoslabError):
        fs.write_bytes(str(p), 0, "x" * (fs.WRITE_PAYLOAD_MAX + 1))
