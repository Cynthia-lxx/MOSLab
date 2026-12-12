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
    assert info["surrogate"] is True
    assert info["family"] == "name_surrogate"
    assert info["tag_name"] == "Symbolic Link"


def test_recycle_entry_file(tmp_path):
    p = tmp_path / "moslab_test_recycle.bin"
    p.write_bytes(b"recycle me")
    out = fs.recycle_entry(str(p))
    assert out["kind"] == "recycle" and out["removed"].endswith("moslab_test_recycle.bin")
    assert not p.exists()


def test_recycle_entry_nonempty_dir(tmp_path):
    d = tmp_path / "moslab_test_recycle_tree"
    d.mkdir()
    (d / "inner.txt").write_bytes(b"x")
    out = fs.recycle_entry(str(d))
    assert out["kind"] == "recycle"
    assert not d.exists()


def test_recycle_entry_missing(tmp_path):
    with pytest.raises(NotFoundError):
        fs.recycle_entry(str(tmp_path / "nope"))


def test_list_dir_localized_name(tmp_path):
    d = tmp_path / "loc"
    d.mkdir()
    # UTF-16LE with BOM so GetPrivateProfileStringW reads the localized name
    (d / "desktop.ini").write_bytes(
        b"\xff\xfe" + "[.ShellClassInfo]\nLocalizedResourceName=本地名 Probe\n".encode("utf-16-le"))
    plain = tmp_path / "plain"
    plain.mkdir()
    try:
        assert fs.kernel32.SetFileAttributesW(str(d), 0x1 | 0x4)   # readonly | system
        fs._localized_cache.clear()
        out = fs.list_dir(str(tmp_path))
        loc = next(e for e in out["entries"] if e["name"] == "loc")
        assert loc["localized"] == "本地名 Probe"
        p2 = next(e for e in out["entries"] if e["name"] == "plain")
        assert "localized" not in p2
    finally:
        fs.kernel32.SetFileAttributesW(str(d), 0x80)   # back to normal so tmp cleanup works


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


# ---------------------------------------------------------------- synthetic MFT

def _build_mft_record():
    """A minimal 1 KiB FILE record: $STANDARD_INFORMATION (resident) +
    $FILE_NAME (resident), fixup array laid out per the 512-byte sectors."""
    rec = bytearray(1024)
    rec[0:4] = b"FILE"
    rec[4:6] = (48).to_bytes(2, "little")      # USA offset
    rec[6:8] = (3).to_bytes(2, "little")       # USA count (1024/512 + 1)
    rec[16:18] = (1).to_bytes(2, "little")     # sequence
    rec[18:20] = (1).to_bytes(2, "little")     # link count
    rec[20:22] = (56).to_bytes(2, "little")    # attrs offset @0x14
    rec[22:24] = (1).to_bytes(2, "little")     # flags: in use
    rec[28:32] = (1024).to_bytes(4, "little")  # allocated @0x1C

    def resident_attr(atype, value):
        head = bytearray(24)
        head[0:4] = atype.to_bytes(4, "little")
        head[4:8] = (24 + len(value)).to_bytes(4, "little")
        head[8] = 0                            # resident
        head[9] = 0                            # name length
        head[10:12] = (24).to_bytes(2, "little")
        head[16:20] = len(value).to_bytes(4, "little")
        head[20:22] = (24).to_bytes(2, "little")
        return bytes(head) + bytes(value)

    si_value = (
        (130000000000000000).to_bytes(8, "little")
        + (130000000000000001).to_bytes(8, "little")
        + (130000000000000002).to_bytes(8, "little")
        + (130000000000000003).to_bytes(8, "little")
    )
    def nonresident_data_attr():
        """$DATA non-resident: 929 clusters x 4 KiB (a 3.6 MiB file), one run.
        Regression for the header offsets: allocated/real sit at +40/+48,
        after the 4 bytes of padding that follow the compression unit."""
        runs = bytes([0x32, 0xA1, 0x03, 0x92, 0xA1, 0x34, 0x00])   # L=2 O=3: 929 clusters, delta +3449234
        head = bytearray(64)
        head[0:4] = (0x80).to_bytes(4, "little")
        head[4:8] = (72).to_bytes(4, "little")      # 64 header + 7 run bytes, 8-aligned
        head[8] = 1                                 # non-resident
        head[10:12] = (64).to_bytes(2, "little")
        head[24:32] = (928).to_bytes(8, "little")   # last VCN
        head[32:34] = (64).to_bytes(2, "little")    # run list offset
        head[40:48] = (929 * 4096).to_bytes(8, "little")            # allocated
        head[48:56] = (929 * 4096 - 252).to_bytes(8, "little")      # real size
        head[56:64] = (929 * 4096 - 252).to_bytes(8, "little")      # initialized size
        return bytes(head) + runs + b"\x00"         # 72 bytes total

    fn_value = (
        (0xD9411).to_bytes(8, "little")        # parent reference
        + b"\x00" * 32                          # four FILETIMEs
        + (1024).to_bytes(8, "little")          # allocated
        + (64).to_bytes(8, "little")            # real size
        + (0).to_bytes(4, "little")             # flags
        + (0).to_bytes(4, "little")             # reparse / effect field
        + bytes([5, 3])                         # name length, namespace (Win32)
        + "a.txt".encode("utf-16-le")
    )
    attrs = resident_attr(0x10, si_value) + resident_attr(0x30, fn_value) + nonresident_data_attr()
    rec[56:56 + len(attrs)] = attrs
    rec[24:28] = (56 + len(attrs)).to_bytes(4, "little")   # bytes in use @0x18

    rec[48:50] = b"\x11\x22"                   # USA check word
    rec[50:52] = b"\xaa\xbb"                   # stored fixup 1
    rec[52:54] = b"\xcc\xdd"                   # stored fixup 2
    rec[510:512] = b"\x11\x22"                 # sector tail 1 (pre-apply)
    rec[1022:1024] = b"\x11\x22"               # sector tail 2
    return bytes(rec)


def test_parse_mft_record_offsets():
    rec = _build_mft_record()
    for start in (12, 16):                     # both FileRecordBuffer layout variants
        raw = (123).to_bytes(8, "little") + (1024).to_bytes(4, "little") + b"\x00" * (start - 12) + rec
        r = fs._parse_mft_record(raw, 123)
        assert r["matched"] and r["returned"] == 123
        assert r["fixup"]["valid"]
        assert r["bytes_in_use"] > 56
        types = [a["type"] for a in r["attributes"]]
        assert "0x10" in types and "0x30" in types
        si = next(a for a in r["attributes"] if a["type"] == "0x10")
        assert si["resident"] and si["times"]["created"] is not None
        fn = next(a for a in r["attributes"] if a["type"] == "0x30")
        assert fn["file_name"]["name"] == "a.txt"
        assert fn["file_name"]["parent_ref"] == 0xD9411
        assert fn["file_name"]["real_size"] == 64
        data = next(a for a in r["attributes"] if a["type"] == "0x80")
        assert data["resident"] is False
        assert data["alloc_size"] == 929 * 4096
        assert data["real_size"] == 929 * 4096 - 252
        assert data["runs"][0]["lcn"] == 3449234 and data["runs"][0]["clusters"] == 929


def test_parse_mft_record_no_signature():
    raw = (1).to_bytes(8, "little") + (1024).to_bytes(4, "little") + b"\x00" * 2048
    with pytest.raises(MoslabError):
        fs._parse_mft_record(raw, 1)


def test_parse_runs():
    buf = bytes([0x11, 8, 100, 0x00])          # L=1 O=1: length 8, delta +100, end
    runs = fs._parse_runs(buf, 0)
    assert runs == [{"lcn_delta": 100, "lcn": 100, "clusters": 8}]
    buf = bytes([0x21, 16, 0, 0, 0, 0, 0x00])  # L=2 O=0 (sparse hole)
    runs = fs._parse_runs(buf, 0)
    assert runs == [{"lcn_delta": 0, "lcn": 0, "clusters": 16}]
