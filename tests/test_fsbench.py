# -*- coding: utf-8 -*-
"""fsbench tests: boot-sector BPB fixtures built from the authoritative
on-disk layouts (never derived from the parser — MFT lesson), volume
enumeration shape, a real small I/O benchmark run, slack statistics on a
temp directory, and the restricted/pass-through error classification of
extents via monkeypatched win32 calls (fswatch-style)."""
import os
import struct

import pytest

from moslab.core import fsbench
from moslab.core.errors import MoslabError, NotFoundError


# ---------------------------------------------------------------- NTFS BPB fixture
# Layout per the published NTFS boot sector structure (linux-ntfs / Microsoft):
# 0x0B bps u16, 0x0D spc u8, 0x28 total u64, 0x30 mftLcn u64, 0x38 mftMirr u64,
# 0x40 clustersPerMftRecord s8, 0x44 clustersPerIndexRecord s8, 0x48 serial u64.

def _ntfs_sector() -> bytes:
    raw = bytearray(512)
    raw[0x00:0x03] = b"\xEB\x52\x90"
    raw[0x03:0x0B] = b"NTFS    "
    struct.pack_into("<H", raw, 0x0B, 512)
    raw[0x0D] = 8                              # cluster = 4096
    raw[0x15] = 0xF8
    struct.pack_into("<H", raw, 0x18, 63)
    struct.pack_into("<H", raw, 0x1A, 255)
    struct.pack_into("<I", raw, 0x1C, 2048)
    struct.pack_into("<Q", raw, 0x28, 0x1000)  # 4096 sectors
    struct.pack_into("<Q", raw, 0x30, 786432)  # $MFT LCN
    struct.pack_into("<Q", raw, 0x38, 393216)
    raw[0x40] = 0xF6                           # -10 -> 2**10 = 1024 bytes per record
    raw[0x44] = 0x01                           # 1 cluster per index record
    struct.pack_into("<Q", raw, 0x48, 0x1122334455667788)
    struct.pack_into("<H", raw, 0x1FE, 0xAA55)
    return bytes(raw)


def _fat32_sector() -> bytes:
    raw = bytearray(512)
    raw[0x03:0x0B] = b"MSWIN4.1"
    struct.pack_into("<H", raw, 0x0B, 512)
    raw[0x0D] = 4                              # cluster = 2048
    struct.pack_into("<H", raw, 0x0E, 32)
    raw[0x10] = 2
    struct.pack_into("<H", raw, 0x11, 0)       # FAT32 root walks the cluster chain
    struct.pack_into("<H", raw, 0x16, 0)       # FAT size 16 field is zero on FAT32
    struct.pack_into("<I", raw, 0x20, 0x1E8480)
    struct.pack_into("<I", raw, 0x24, 1536)    # FAT size 32
    struct.pack_into("<I", raw, 0x2C, 2)       # root cluster
    raw[0x52:0x5A] = b"FAT32   "
    struct.pack_into("<H", raw, 0x1FE, 0xAA55)
    return bytes(raw)


def _exfat_sector() -> bytes:
    raw = bytearray(512)
    raw[0x03:0x0B] = b"EXFAT   "
    struct.pack_into("<Q", raw, 0x40, 0)       # partition offset
    struct.pack_into("<Q", raw, 0x48, 0x1000)  # volume length (sectors)
    struct.pack_into("<I", raw, 0x50, 2048)    # fat offset
    struct.pack_into("<I", raw, 0x54, 256)     # fat length
    struct.pack_into("<I", raw, 0x58, 2304)    # cluster heap offset
    struct.pack_into("<I", raw, 0x5C, 512)     # cluster count
    struct.pack_into("<I", raw, 0x60, 4)       # root cluster
    raw[0x6C] = 9                              # 1 << 9 = 512 bytes per sector
    raw[0x6D] = 3                              # 1 << 3 = 8 sectors per cluster
    return bytes(raw)


def test_parse_ntfs_bpb_fields_at_authoritative_offsets():
    r = fsbench._parse_boot_sector(_ntfs_sector(), "NTFS")
    assert r["layout"] == "NTFS"
    by_name = {f["name"]: f for f in r["fields"]}
    assert by_name["每扇区字节数"]["value"] == 512
    assert by_name["每扇区字节数"]["off"] == 0x0B
    assert by_name["每簇扇区数"]["value"] == 8
    assert by_name["$MFT 起始簇"]["value"] == 786432
    assert by_name["$MFT 起始簇"]["off"] == 0x30
    # signed byte: 0xF6 means 2**10 bytes, not 246 clusters
    assert by_name["MFT 记录簇数"]["value"] == "0xF6"
    assert "2^10" in by_name["MFT 记录簇数"]["note"]
    assert by_name["索引记录簇数"]["note"] == "1 簇"
    assert by_name["卷序列号"]["value"] == "0x1122334455667788"
    assert by_name["结束标记"]["value"] == "0xAA55"


def test_parse_fat32_bpb_fields():
    r = fsbench._parse_boot_sector(_fat32_sector(), "FAT32")
    assert r["layout"] == "FAT32"
    by_name = {f["name"]: f for f in r["fields"]}
    assert by_name["每簇扇区数"]["value"] == 4
    assert by_name["FAT 表份数"]["value"] == 2
    assert by_name["根目录项数"]["value"] == 0
    assert by_name["每 FAT 扇区数 32"]["value"] == 1536
    assert by_name["每 FAT 扇区数 32"]["off"] == 0x24
    assert by_name["根目录首簇"]["value"] == 2
    assert by_name["FS 类型标记"]["value"] == "FAT32"


def test_parse_exfat_bpb_fields():
    r = fsbench._parse_boot_sector(_exfat_sector(), "exFAT")
    assert r["layout"] == "exFAT"
    by_name = {f["name"]: f for f in r["fields"]}
    assert by_name["每扇区字节数"]["value"] == 512
    assert by_name["每簇扇区数"]["value"] == 8
    assert by_name["簇堆起始扇区"]["value"] == 2304
    assert by_name["根目录首簇"]["value"] == 4
    assert by_name["每扇区字节数"]["note"] == "按 2 的幂编码"


def test_parse_boot_sector_unsupported_fs():
    raw = bytearray(512)
    raw[0x03:0x0B] = b"ReFS    "
    with pytest.raises(MoslabError) as exc:
        fsbench._parse_boot_sector(bytes(raw), "ReFS")
    assert exc.value.code == "unsupported_fs"


# ---------------------------------------------------------------- volumes

def test_volumes_shape():
    vols = fsbench.volumes()
    assert vols, "at least one drive letter is expected"
    for v in vols:
        assert set(v) >= {"letter", "fs", "fs_flags", "drive_type", "cluster_bytes",
                          "total", "free", "low_space", "empty_drive", "bpb_capable"}
    ntfs = [v for v in vols if v["fs"] == "NTFS" and v["drive_type"] == "fixed"]
    assert ntfs, "a fixed NTFS volume is expected on this machine"
    assert ntfs[0]["bpb_capable"] and ntfs[0]["cluster_bytes"]


# ---------------------------------------------------------------- boot sector gating

def test_boot_sector_restricted_without_admin(monkeypatch):
    monkeypatch.setattr(fsbench, "is_admin", lambda: False)
    r = fsbench.boot_sector("C:")
    assert r["restricted"] is True and r["fs"] == "NTFS" and r["letter"] == "C:"


def test_boot_sector_unsupported_volume():
    with pytest.raises(MoslabError) as exc:
        fsbench.boot_sector("Q:")          # absent letter -> volume query fails
    assert exc.value.code in ("unsupported_fs", "open_failed", "query_failed")


# ---------------------------------------------------------------- io bench sessions (real, small)

def test_io_session_prepare_run_cleanup(tmp_path):
    s = fsbench.io_prepare(str(tmp_path), size_mb=8, write_mode="random", unbuffered=True)
    assert s["size_bytes"] == 8 * 1024 * 1024
    assert s["write_mode"] == "random" and s["unbuffered"] is True
    assert os.path.exists(s["path"])
    w = fsbench.io_run(s["session"], profile="seq1m-q1t1", direction="write",
                       warmup=True, round_index=0)
    assert w["warmup"] is True and w["ops"] == 8 and w["mbps"] > 0
    r = fsbench.io_run(s["session"], profile="seq1m-q1t1", direction="read",
                       warmup=False, round_index=1)
    assert r["warmup"] is False and r["ops"] == 8
    assert r["ms"] > 0 and r["mbps"] > 0 and r["avg_us"] > 0
    c = fsbench.io_cleanup(s["session"])
    assert c["removed"] is True
    assert not os.path.exists(s["path"]), "scratch file must be removed"
    with pytest.raises(NotFoundError):
        fsbench.io_run(s["session"])


def test_io_session_multithread_profile_full_sweep(tmp_path):
    s = fsbench.io_prepare(str(tmp_path), size_mb=16, write_mode="zero", unbuffered=True)
    try:
        r = fsbench.io_run(s["session"], profile="rnd4k-q32t16", direction="read")
        # 16 threads sweep the whole 16 MiB file in 4 KiB blocks, each once
        assert r["ops"] == 4096
        assert r["mbps"] > 0 and r["avg_us"] > 0
    finally:
        fsbench.io_cleanup(s["session"])


def test_io_run_rejects_unknown_profile(tmp_path):
    s = fsbench.io_prepare(str(tmp_path), size_mb=8)
    try:
        with pytest.raises(MoslabError):
            fsbench.io_run(s["session"], profile="nope")
        with pytest.raises(MoslabError):
            fsbench.io_run(s["session"], direction="append")
    finally:
        fsbench.io_cleanup(s["session"])


# ---------------------------------------------------------------- slack

def test_slack_real_directory_and_cache(tmp_path):
    for name, size in (("a.bin", 1000), ("b.bin", 4097), ("c.bin", 300000)):
        (tmp_path / name).write_bytes(b"\0" * size)
    r1 = fsbench.slack(str(tmp_path))
    assert r1["files"] == 3 and not r1["truncated"]
    assert r1["total_logical"] == 1000 + 4097 + 300000
    assert r1["total_occupied"] >= r1["total_logical"]
    assert r1["total_slack"] == r1["total_occupied"] - r1["total_logical"]
    assert 0 <= r1["waste_pct"] < 100
    assert sum(b["count"] for b in r1["buckets"]) == 3
    assert r1["cached"] is False
    r2 = fsbench.slack(str(tmp_path))
    assert r2["cached"] is True and r2["files"] == 3
    r3 = fsbench.slack(str(tmp_path), force=True)
    assert r3["cached"] is False


def test_slack_missing_dir():
    from moslab.core.errors import NotFoundError
    with pytest.raises(NotFoundError):
        fsbench.slack(r"Q:\\does\\not\\exist")


# ---------------------------------------------------------------- extents classification

def test_extents_restricted_on_denied_open(monkeypatch):
    monkeypatch.setattr(fsbench, "_norm", lambda p: p)
    monkeypatch.setattr(os.path, "exists", lambda p: True)

    def denied_create(*args, **kwargs):
        return fsbench.INVALID_HANDLE

    monkeypatch.setattr(fsbench.kernel32, "CreateFileW", denied_create)
    monkeypatch.setattr(fsbench, "_win_err", lambda: 5)
    monkeypatch.setattr(fsbench.kernel32, "CloseHandle", lambda h: 1)
    r = fsbench.extents("C:\\whatever.txt")
    assert r["restricted"] is True and r["runs"] == []


def test_extents_restricted_on_denied_fsctl(monkeypatch):
    monkeypatch.setattr(fsbench, "_norm", lambda p: p)
    monkeypatch.setattr(os.path, "exists", lambda p: True)
    monkeypatch.setattr(fsbench.kernel32, "CreateFileW", lambda *a: 1)
    monkeypatch.setattr(fsbench.kernel32, "DeviceIoControl", lambda *a: False)
    monkeypatch.setattr(fsbench, "_win_err", lambda: 5)
    monkeypatch.setattr(fsbench.kernel32, "CloseHandle", lambda h: 1)
    r = fsbench.extents("C:\\whatever.txt")
    assert r["restricted"] is True and r["runs"] == []


def test_extents_passes_other_codes_through(monkeypatch):
    monkeypatch.setattr(fsbench, "_norm", lambda p: p)
    monkeypatch.setattr(os.path, "exists", lambda p: True)
    monkeypatch.setattr(fsbench.kernel32, "CreateFileW", lambda *a: 1)
    monkeypatch.setattr(fsbench.kernel32, "DeviceIoControl", lambda *a: False)
    monkeypatch.setattr(fsbench, "_win_err", lambda: 21)   # ERROR_NOT_READY
    monkeypatch.setattr(fsbench.kernel32, "CloseHandle", lambda h: 1)
    with pytest.raises(MoslabError) as exc:
        fsbench.extents("C:\\whatever.txt")
    assert exc.value.code == "query_failed"
    assert exc.value.detail["win32"] == 21


def test_extents_resident_file_neutral(monkeypatch):
    monkeypatch.setattr(fsbench, "_norm", lambda p: p)
    monkeypatch.setattr(os.path, "exists", lambda p: True)
    monkeypatch.setattr(fsbench.kernel32, "CreateFileW", lambda *a: 1)
    monkeypatch.setattr(fsbench.kernel32, "DeviceIoControl", lambda *a: False)
    monkeypatch.setattr(fsbench, "_win_err", lambda: 87)   # ERROR_INVALID_PARAMETER
    monkeypatch.setattr(fsbench.kernel32, "CloseHandle", lambda h: 1)
    r = fsbench.extents("C:\\whatever.txt")
    assert r["resident"] is True and r["runs"] == []


def test_extents_real_file_runs():
    probe = os.path.join(os.path.dirname(__file__), "..", "README.md")
    r = fsbench.extents(probe)
    assert r["restricted"] is False
    if r.get("resident"):
        assert r["runs"] == []
    else:
        assert r["fragments"] >= 1
        assert all(("clusters" in run or i == len(r["runs"]) - 1)
                   for i, run in enumerate(r["runs"]))
