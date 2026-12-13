# -*- coding: utf-8 -*-
"""Filesystem performance & volume lab core (MOS 4.3.7 VFS + 4.4.1/4.4.4/4.4.5).

volumes(): every drive letter via GetLogicalDrives + GetVolumeInformationW
(label, fs name, flags decoded to names, serial) + GetDiskFreeSpaceW
(cluster geometry) + GetDiskFreeSpaceExW (capacity). The Files reference
(Refs\\Files-main, DriveCatalog.cs) informs the shape: drive-type naming
and a low-space warning at 90% usage; an empty CD-ROM drive reports
total == 0.

boot_sector(letter): admin-gated read of \\\\.\\X: sector 0 (GENERIC_READ
on a volume device is what Windows restricts), then the BPB is dissected
per on-disk layout — NTFS / FAT12/16/32 / exFAT each get their own field
table. A non-admin caller gets the restricted marker; the field offsets
follow the authoritative on-disk structures (same discipline as the MFT
dissection: fixtures are built from the published layout, never derived
from the parser).

io_bench(...): sequential write, sequential read twice (the cache effect:
the second pass is visibly faster), then random reads — all on a scratch
file that is deleted afterwards. Explicit trigger only, QPC timing.

slack(path): one-pass directory sample (optionally recursive with a file
cap, reparse entries skipped) -> logical size vs cluster-rounded on-disk
usage vs waste. Session-cached: a repeat call returns the cached numbers
unless force=True.

extents(path): FSCTL_GET_RETRIEVAL_POINTERS run list for one file. The
fswatch lesson applies: the win32 code of a failed FSCTL is the
permission truth — a denied call maps to the restricted marker, other
codes pass through with their codes intact.
"""
from __future__ import annotations

import ctypes
import os
import random
import struct
import threading
import time
from datetime import datetime, timezone

from moslab.core.errors import InvalidPathError, MoslabError, NotFoundError
from moslab.core.fs import (
    GENERIC_READ,
    INVALID_HANDLE,
    OPEN_EXISTING,
    FILE_SHARE_DELETE,
    FILE_SHARE_READ,
    FILE_SHARE_WRITE,
    _norm,
    _win32_open_error,
    _win_err,
    is_admin,
    kernel32,
)

# ---------------------------------------------------------------- constants

FILE_READ_ATTRIBUTES = 0x0080
FSCTL_GET_RETRIEVAL_POINTERS = 0x00090073   # CTL_CODE(FS, 28, METHOD_NEITHER, FILE_ANY_ACCESS)

CREATE_ALWAYS = 2
FILE_ATTRIBUTE_NORMAL = 0x80
ERROR_MORE_DATA = 234

IO_SIZE_MB_MIN, IO_SIZE_MB_MAX = 8, 512
IO_BLOCK_KB_CHOICES = (4, 64, 1024)
IO_RAND_OPS_MAX = 4096

SLACK_FILE_CAP = 5000            # hard cap for one sample (explicit trigger)
SLACK_CACHE_MAX = 16             # session cache entries, capped like _LOCALIZED_CACHE_MAX

ERROR_ACCESS_DENIED = 5
ERROR_INVALID_PARAMETER = 87

DRIVE_TYPE_NAMES = {0: "unknown", 1: "removable", 2: "removable", 3: "fixed",
                    4: "remote", 5: "cdrom", 6: "ramdisk"}

FS_FLAG_NAMES = [
    (0x00000001, "case_sensitive_search"),
    (0x00000002, "case_preserved_names"),
    (0x00000004, "unicode_on_disk"),
    (0x00000008, "persistent_acls"),
    (0x00000010, "file_compression"),
    (0x00000040, "volume_quotas"),
    (0x00000080, "sparse_files"),
    (0x00000100, "reparse_points"),
    (0x00000200, "remote_storage"),
    (0x00008000, "volume_is_compressed"),
    (0x00010000, "object_ids"),
    (0x00020000, "encryption"),
    (0x00040000, "named_streams"),
    (0x00080000, "read_only_volume"),
    (0x00200000, "transactions"),
    (0x00400000, "hard_links"),
    (0x00800000, "extended_attributes"),
    (0x01000000, "open_by_file_id"),
    (0x02000000, "usn_journal"),
]

BPB_FS_NAMES = {"NTFS", "FAT12", "FAT16", "FAT32", "exFAT"}

# ---------------------------------------------------------------- helpers


def _set_argtypes() -> None:
    """64-bit handles truncate without explicit argtypes (standing rule)."""
    kernel32.CreateFileW.argtypes = (
        ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
    )
    kernel32.CreateFileW.restype = ctypes.c_void_p
    kernel32.ReadFile.argtypes = (
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
    )
    kernel32.ReadFile.restype = ctypes.c_int
    kernel32.WriteFile.argtypes = (
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
    )
    kernel32.WriteFile.restype = ctypes.c_int
    kernel32.SetFilePointerEx.argtypes = (
        ctypes.c_void_p, ctypes.c_longlong, ctypes.POINTER(ctypes.c_longlong), ctypes.c_uint32,
    )
    kernel32.SetFilePointerEx.restype = ctypes.c_int
    kernel32.FlushFileBuffers.argtypes = (ctypes.c_void_p,)
    kernel32.FlushFileBuffers.restype = ctypes.c_int
    kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
    kernel32.CloseHandle.restype = ctypes.c_int
    kernel32.DeviceIoControl.argtypes = (
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
        ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
    )
    kernel32.DeviceIoControl.restype = ctypes.c_int
    kernel32.GetLogicalDrives.argtypes = ()
    kernel32.GetLogicalDrives.restype = ctypes.c_uint32
    kernel32.GetDriveTypeW.argtypes = (ctypes.c_wchar_p,)
    kernel32.GetDriveTypeW.restype = ctypes.c_uint32
    kernel32.GetVolumeInformationW.argtypes = (
        ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32),
        ctypes.POINTER(ctypes.c_uint32), ctypes.c_wchar_p, ctypes.c_uint32,
    )
    kernel32.GetVolumeInformationW.restype = ctypes.c_int
    kernel32.GetDiskFreeSpaceW.argtypes = (
        ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32),
        ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32),
    )
    kernel32.GetDiskFreeSpaceW.restype = ctypes.c_int
    kernel32.GetDiskFreeSpaceExW.argtypes = (
        ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_ulonglong),
        ctypes.POINTER(ctypes.c_ulonglong), ctypes.POINTER(ctypes.c_ulonglong),
    )
    kernel32.GetDiskFreeSpaceExW.restype = ctypes.c_int
    kernel32.QueryPerformanceCounter.argtypes = (ctypes.POINTER(ctypes.c_longlong),)
    kernel32.QueryPerformanceCounter.restype = ctypes.c_int
    kernel32.QueryPerformanceFrequency.argtypes = (ctypes.POINTER(ctypes.c_longlong),)
    kernel32.QueryPerformanceFrequency.restype = ctypes.c_int


_set_argtypes()

FILE_BEGIN = 0


class _Qpc:
    """QueryPerformanceCounter pair -> elapsed seconds."""

    def __init__(self) -> None:
        freq = ctypes.c_longlong(0)
        kernel32.QueryPerformanceFrequency(ctypes.byref(freq))
        self._freq = freq.value or 1
        self._start = ctypes.c_longlong(0)

    def __enter__(self) -> "_Qpc":
        kernel32.QueryPerformanceCounter(ctypes.byref(self._start))
        return self

    def __exit__(self, *exc) -> None:
        end = ctypes.c_longlong(0)
        kernel32.QueryPerformanceCounter(ctypes.byref(end))
        self.ms = (end.value - self._start.value) * 1000.0 / self._freq


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="milliseconds")


def _volume_root(path: str) -> str:
    drive, _ = os.path.splitdrive(path)
    return (drive or "C:") + "\\"


def _cluster_geometry(root: str) -> tuple[int, int] | None:
    """(cluster_bytes, sector_bytes) or None when the volume hides it."""
    sect, bps, _free, _total = (ctypes.c_uint32() for _ in range(4))
    if kernel32.GetDiskFreeSpaceW(root, ctypes.byref(sect), ctypes.byref(bps),
                                  ctypes.byref(_free), ctypes.byref(_total)):
        return sect.value * bps.value, bps.value
    return None


# ---------------------------------------------------------------- volumes


def volumes() -> list[dict]:
    bitmask = kernel32.GetLogicalDrives()
    result = []
    for i in range(26):
        if not (bitmask >> i) & 1:
            continue
        letter = chr(ord("A") + i)
        root = f"{letter}:\\"
        dtype = kernel32.GetDriveTypeW(root)
        label, fs_name, serial, flags = "", "", None, 0
        lbuf = ctypes.create_unicode_buffer(64)
        fbuf = ctypes.create_unicode_buffer(64)
        serial_v, max_len, flag_v = ctypes.c_uint32(), ctypes.c_uint32(), ctypes.c_uint32()
        if kernel32.GetVolumeInformationW(root, lbuf, 64, ctypes.byref(serial_v),
                                          ctypes.byref(max_len), ctypes.byref(flag_v),
                                          fbuf, 64):
            label, fs_name, serial, flags = lbuf.value, fbuf.value, serial_v.value, flag_v.value
        free_q, total_q = ctypes.c_ulonglong(), ctypes.c_ulonglong()
        has_space = bool(kernel32.GetDiskFreeSpaceExW(
            root, ctypes.byref(free_q), ctypes.byref(total_q), None))
        total = total_q.value if has_space else None
        free = free_q.value if has_space else None
        geom = _cluster_geometry(root)
        low_space = bool(total and free is not None and total > 0 and free / total < 0.1)
        result.append({
            "letter": f"{letter}:",
            "label": label,
            "fs": fs_name,
            "fs_flags": [name for mask, name in FS_FLAG_NAMES if flags & mask],
            "serial": f"{serial:08X}" if serial else None,
            "drive_type": DRIVE_TYPE_NAMES.get(dtype, "unknown"),
            "cluster_bytes": geom[0] if geom else None,
            "sector_bytes": geom[1] if geom else None,
            "total": total,
            "free": free,
            "low_space": low_space,
            "empty_drive": dtype == 5 and not total,
            "bpb_capable": fs_name in BPB_FS_NAMES,
        })
    return result


# ---------------------------------------------------------------- boot sector


def _f(offset: int, length: int, name: str, value, note: str = "",
       note_t: str = "", note_a: dict | None = None) -> dict:
    # note is the zh display string (and the test fixture); note_t/note_a is
    # the i18n template + params the frontend expands via t(note_t, note_a).
    d = {"off": offset, "len": length, "name": name, "value": value, "note": note}
    if note_t:
        d["note_t"] = note_t
    if note_a:
        d["note_a"] = note_a
    return d


def _parse_ntfs_bpb(raw: bytes) -> list[dict]:
    u16 = lambda o: struct.unpack_from("<H", raw, o)[0]
    u32 = lambda o: struct.unpack_from("<I", raw, o)[0]
    u64 = lambda o: struct.unpack_from("<Q", raw, o)[0]
    spc = raw[0x0D]
    # signed byte: negative encodes 2**|n| bytes per record, positive = clusters
    mft_rec = struct.unpack_from("<b", raw, 0x40)[0]
    idx_rec = struct.unpack_from("<b", raw, 0x44)[0]
    mft_rec_note = ((f"2^{-mft_rec} 字节", "2^{n} 字节", {"n": -mft_rec}) if mft_rec < 0
                    else (f"{mft_rec} 簇", "{n} 簇", {"n": mft_rec}))
    idx_rec_note = ((f"2^{-idx_rec} 字节", "2^{n} 字节", {"n": -idx_rec}) if idx_rec < 0
                    else (f"{idx_rec} 簇", "{n} 簇", {"n": idx_rec}))
    return [
        _f(0x03, 8, "OEM 名称", raw[0x03:0x0B].decode("ascii", "replace").rstrip() or "—",
           "NTFS 卷此处恒为 NTFS"),
        _f(0x0B, 2, "每扇区字节数", u16(0x0B)),
        _f(0x0D, 1, "每簇扇区数", spc, f"簇 = {spc * u16(0x0B)} 字节",
           note_t="簇 = {n} 字节", note_a={"n": spc * u16(0x0B)}),
        _f(0x0E, 2, "保留扇区", u16(0x0E), "NTFS 恒为 0"),
        _f(0x15, 1, "介质描述符", f"0x{raw[0x15]:02X}"),
        _f(0x18, 2, "每磁道扇区数", u16(0x18)),
        _f(0x1A, 2, "磁头数", u16(0x1A)),
        _f(0x1C, 4, "隐藏扇区", u32(0x1C)),
        _f(0x28, 8, "卷总扇区数", u64(0x28), "NTFS 用 64 位字段表达卷大小"),
        _f(0x30, 8, "$MFT 起始簇", u64(0x30), "MFT 的 LCN"),
        _f(0x38, 8, "$MFTMirr 起始簇", u64(0x38)),
        _f(0x40, 1, "MFT 记录簇数", f"0x{mft_rec & 0xFF:02X}", mft_rec_note[0],
           note_t=mft_rec_note[1], note_a=mft_rec_note[2]),
        _f(0x44, 1, "索引记录簇数", f"0x{idx_rec & 0xFF:02X}", idx_rec_note[0],
           note_t=idx_rec_note[1], note_a=idx_rec_note[2]),
        _f(0x48, 8, "卷序列号", f"0x{u64(0x48):016X}"),
        _f(0x1FE, 2, "结束标记", f"0x{u16(0x1FE):04X}", "0xAA55"),
    ]


def _parse_fat_bpb(raw: bytes) -> list[dict]:
    u16 = lambda o: struct.unpack_from("<H", raw, o)[0]
    u32 = lambda o: struct.unpack_from("<I", raw, o)[0]
    spc = raw[0x0D]
    nfats = raw[0x10]
    fat16_size = u16(0x16)
    fat32_size = u32(0x24)
    is32 = fat32_size and not fat16_size
    root_clus = u32(0x2C)
    bps = u16(0x0B)
    fields = [
        _f(0x03, 8, "OEM 名称", raw[0x03:0x0B].decode("ascii", "replace").rstrip() or "—"),
        _f(0x0B, 2, "每扇区字节数", bps),
        _f(0x0D, 1, "每簇扇区数", spc, f"簇 = {spc * bps} 字节",
           note_t="簇 = {n} 字节", note_a={"n": spc * bps}),
        _f(0x0E, 2, "保留扇区", u16(0x0E)),
        _f(0x10, 1, "FAT 表份数", nfats, "通常为 2"),
        _f(0x11, 2, "根目录项数", u16(0x11) if not is32 else 0,
           "FAT32 根目录走簇链，此项为 0"),
        _f(0x13, 2, "总扇区数 16", u16(0x13), "0 表示用 32 位字段"),
        _f(0x15, 1, "介质描述符", f"0x{raw[0x15]:02X}"),
        _f(0x16, 2, "每 FAT 扇区数 16", fat16_size, "FAT32 用 0x24 的 32 位字段"),
    ]
    if is32:
        fields += [
            _f(0x20, 4, "总扇区数 32", u32(0x20)),
            _f(0x24, 4, "每 FAT 扇区数 32", fat32_size),
            _f(0x2C, 4, "根目录首簇", root_clus, "FAT32 根目录是普通簇链"),
        ]
        fstype = raw[0x52:0x5A].decode("ascii", "replace").rstrip()
        fields.append(_f(0x52, 8, "FS 类型标记", fstype or "—", "FAT32 位于 0x52"))
    else:
        fields += [
            _f(0x18, 2, "每磁道扇区数", u16(0x18)),
            _f(0x1A, 2, "磁头数", u16(0x1A)),
            _f(0x1C, 4, "隐藏扇区", u32(0x1C)),
            _f(0x20, 4, "总扇区数 32", u32(0x20), "0 表示用 0x13 的 16 位字段"),
            _f(0x36, 8, "FS 类型标记", raw[0x36:0x3E].decode("ascii", "replace").rstrip() or "—"),
        ]
    fields.append(_f(0x1FE, 2, "结束标记", f"0x{u16(0x1FE):04X}", "0xAA55"))
    return fields


def _parse_exfat_bpb(raw: bytes) -> list[dict]:
    u32 = lambda o: struct.unpack_from("<I", raw, o)[0]
    u64 = lambda o: struct.unpack_from("<Q", raw, o)[0]
    bps = 1 << raw[0x6C]
    spc = 1 << raw[0x6D]
    return [
        _f(0x03, 8, "OEM 名称", raw[0x03:0x0B].decode("ascii", "replace").rstrip() or "—"),
        _f(0x0B, 53, "必须为零区", "0" if raw[0x0B:0x40].count(0) == 53 else "非零",
           "exFAT 用零区取代 FAT 的 BPB"),
        _f(0x40, 8, "分区起始偏移", u64(0x40), "扇区单位"),
        _f(0x48, 8, "卷长度", u64(0x48), "扇区单位"),
        _f(0x50, 4, "FAT 表起始扇区", u32(0x50)),
        _f(0x54, 4, "FAT 表长度", u32(0x54), "扇区单位"),
        _f(0x58, 4, "簇堆起始扇区", u32(0x58)),
        _f(0x5C, 4, "簇总数", u32(0x5C)),
        _f(0x60, 4, "根目录首簇", u32(0x60)),
        _f(0x64, 4, "卷序列号", f"0x{u32(0x64):08X}"),
        _f(0x6C, 1, "每扇区字节数", bps, "按 2 的幂编码"),
        _f(0x6D, 1, "每簇扇区数", spc, f"簇 = {spc * bps} 字节",
           note_t="簇 = {n} 字节", note_a={"n": spc * bps}),
    ]


def _parse_boot_sector(raw: bytes, fs_name: str) -> dict:
    """Dispatch on the OEM name found in the sector itself (authoritative),
    with the volume's reported fs name as the fallback."""
    oem = raw[0x03:0x0B].decode("ascii", "replace").rstrip()
    if oem == "NTFS" or (not oem and fs_name == "NTFS"):
        return {"layout": "NTFS", "fields": _parse_ntfs_bpb(raw)}
    if oem == "EXFAT" or (not oem and fs_name == "exFAT"):
        return {"layout": "exFAT", "fields": _parse_exfat_bpb(raw)}
    if oem.startswith("FAT") or fs_name.startswith("FAT"):
        fat32 = fs_name == "FAT32" or raw[0x52:0x5A].startswith(b"FAT32")
        return {"layout": "FAT32" if fat32 else "FAT", "fields": _parse_fat_bpb(raw)}
    raise MoslabError("unsupported_fs", "This file system has no BPB layout to dissect",
                      {"fs": fs_name or oem or "unknown"})


def _open_volume(letter: str) -> int:
    root = f"\\\\.\\{letter}"
    handle = kernel32.CreateFileW(
        root, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, None,
        OPEN_EXISTING, 0, None,
    )
    if handle == INVALID_HANDLE or handle is None:
        code = _win_err()
        raise MoslabError(_win32_open_error(code), "The volume cannot be opened",
                          {"win32": code})
    return handle


def boot_sector(letter: str) -> dict:
    """Admin-gated: GENERIC_READ on \\\\.\\X: is the restricted operation.
    A denied open or a denied read both map to the restricted marker —
    the win32 code of the failing call is the permission truth."""
    letter = (letter or "").strip().rstrip("\\/")[:2] or "C:"
    root = f"{letter}\\"
    fbuf = ctypes.create_unicode_buffer(64)
    fs_name = ""
    if kernel32.GetVolumeInformationW(root, None, 0, None, None, None, fbuf, 64):
        fs_name = fbuf.value
    if fs_name not in BPB_FS_NAMES:
        raise MoslabError("unsupported_fs", "This file system has no BPB layout to dissect",
                          {"fs": fs_name or "unknown"})
    if not is_admin():
        return {"restricted": True, "letter": letter, "fs": fs_name}
    handle = _open_volume(letter)
    try:
        buf = ctypes.create_string_buffer(512)
        read = ctypes.c_uint32(0)
        if not kernel32.ReadFile(handle, buf, 512, ctypes.byref(read), None):
            code = _win_err()
            if code == ERROR_ACCESS_DENIED:
                return {"restricted": True, "letter": letter, "fs": fs_name}
            raise MoslabError("read_failed", "The boot sector cannot be read",
                              {"win32": code})
        raw = buf.raw[:512]
    finally:
        kernel32.CloseHandle(handle)
    parsed = _parse_boot_sector(raw, fs_name)
    return {
        "restricted": False,
        "letter": letter,
        "fs": fs_name,
        "layout": parsed["layout"],
        "size": len(raw),
        "hex": raw.hex(),
        "fields": parsed["fields"],
    }


# ---------------------------------------------------------------- I/O benchmark


def _rw_all(handle: int, buf: ctypes.Array, write: bool) -> None:
    fn = kernel32.WriteFile if write else kernel32.ReadFile
    done = ctypes.c_uint32(0)
    if not fn(handle, buf, len(buf), ctypes.byref(done), None) or done.value != len(buf):
        raise MoslabError("io_failed", "The scratch file operation failed",
                          {"win32": _win_err(), "write": write})


def io_bench(dirpath: str, size_mb: int = 64, block_kb: int = 1024,
             rand_ops: int = 256) -> dict:
    """Explicit-trigger scratch benchmark: sequential write, sequential
    read twice (cache effect), random reads; the scratch file is removed
    afterwards. Everything is one caller-visible operation, no caching."""
    p = _norm(dirpath)
    if not os.path.isdir(p):
        raise NotFoundError("The directory does not exist", {"path": p})
    size_mb = max(IO_SIZE_MB_MIN, min(int(size_mb), IO_SIZE_MB_MAX))
    if int(block_kb) not in IO_BLOCK_KB_CHOICES:
        raise InvalidPathError("Unsupported block size",
                               {"block_kb": block_kb,
                                "choices": list(IO_BLOCK_KB_CHOICES)})
    block_kb = int(block_kb)
    rand_ops = max(16, min(int(rand_ops), IO_RAND_OPS_MAX))

    block = block_kb * 1024
    total_bytes = size_mb * 1024 * 1024
    blocks = total_bytes // block
    scratch = os.path.join(p, f"MOSLab-iobench-{os.getpid()}.bin")
    payload = ctypes.create_string_buffer(b"\xA5" * block)
    gen = random.Random(0xF5AC)          # deterministic offsets for reproducible runs

    handle = kernel32.CreateFileW(
        scratch, GENERIC_READ | 0x40000000, 0, None, CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL, None,   # GENERIC_WRITE | GENERIC_READ on a fresh scratch file
    )
    if handle == INVALID_HANDLE or handle is None:
        code = _win_err()
        raise MoslabError(_win32_open_error(code), "The scratch file cannot be created",
                          {"win32": code, "path": scratch})
    try:
        with _Qpc() as q:
            for _ in range(blocks):
                _rw_all(handle, payload, write=True)
        write_ms = q.ms
        kernel32.FlushFileBuffers(handle)
        kernel32.CloseHandle(handle)

        handle = kernel32.CreateFileW(
            scratch, GENERIC_READ, 0, None, OPEN_EXISTING, 0x80, None)
        if handle == INVALID_HANDLE or handle is None:
            code = _win_err()
            raise MoslabError(_win32_open_error(code), "The scratch file cannot be reopened",
                              {"win32": code})
        rbuf = ctypes.create_string_buffer(block)
        passes = []
        for _pass in range(2):
            with _Qpc() as q:
                for i in range(blocks):
                    pos = ctypes.c_longlong(i * block)
                    kernel32.SetFilePointerEx(handle, pos, None, FILE_BEGIN)
                    _rw_all(handle, rbuf, write=False)
            passes.append({"pass": _pass + 1, "ms": round(q.ms, 2),
                           "mbps": round(total_bytes / 1048576 / (q.ms / 1000), 1)})
        with _Qpc() as q:
            for off in gen.sample(range(blocks), min(rand_ops, blocks)):
                pos = ctypes.c_longlong(off * block)
                kernel32.SetFilePointerEx(handle, pos, None, FILE_BEGIN)
                _rw_all(handle, rbuf, write=False)
        rand_ms = q.ms
    finally:
        kernel32.CloseHandle(handle)
        try:
            os.remove(scratch)
        except OSError:
            pass

    rand_count = min(rand_ops, blocks)
    return {
        "file": scratch,
        "size_bytes": total_bytes,
        "block_bytes": block,
        "blocks": blocks,
        "cluster_bytes": (_cluster_geometry(_volume_root(p)) or (None, None))[0],
        "seq_write": {"ms": round(write_ms, 2),
                      "mbps": round(total_bytes / 1048576 / (write_ms / 1000), 1)},
        "seq_read": passes,
        "rand_read": {"ops": rand_count, "ms": round(rand_ms, 2),
                      "iops": round(rand_count / (rand_ms / 1000), 1) if rand_ms else 0,
                      "avg_us": round(rand_ms * 1000 / rand_count, 1) if rand_count else 0},
    }


# ---------------------------------------------------------------- cluster slack


_slack_cache: dict[str, dict] = {}
_slack_lock = threading.Lock()


def _slack_walk(path: str, subtree: bool) -> tuple[list[tuple[int, int]], bool]:
    """(logical_size, occupied_units) rows in cluster units are computed by
    the caller; here we only collect logical sizes and flag truncation."""
    sizes: list[int] = []
    truncated = False
    roots = [path]
    while roots:
        cur = roots.pop(0)
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    if entry.is_symlink():
                        continue                     # reparse entries never recurse
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if subtree:
                                roots.append(entry.path)
                            continue
                        sizes.append(entry.stat(follow_symlinks=False).st_size)
                    except OSError:
                        continue
                    if len(sizes) >= SLACK_FILE_CAP:
                        truncated = True
                        roots.clear()
                        break
        except OSError:
            continue
    return sizes, truncated


def slack(path: str, force: bool = False) -> dict:
    """Explicit-trigger directory sample; session-cached by path."""
    p = _norm(path)
    if not os.path.isdir(p):
        raise NotFoundError("The directory does not exist", {"path": p})
    with _slack_lock:
        cached = _slack_cache.get(p)
        if cached and not force:
            return {**cached, "cached": True}
    root = _volume_root(p)
    geom = _cluster_geometry(root)
    cluster = geom[0] if geom else 4096
    sizes, truncated = _slack_walk(p, subtree=True)
    files = len(sizes)
    total_logical = sum(sizes)
    total_occupied = sum(max(1, -(-s // cluster)) * cluster for s in sizes) if files else 0
    total_slack = total_occupied - total_logical
    buckets = [
        {"bucket": "zero", "count": 0},
        {"bucket": "small", "count": 0},       # <= 4 KiB slack
        {"bucket": "medium", "count": 0},      # <= 64 KiB slack
        {"bucket": "large", "count": 0},       # <= 1 MiB slack
        {"bucket": "huge", "count": 0},        # > 1 MiB slack
    ]
    for s in sizes:
        wasted = max(1, -(-s // cluster)) * cluster - s
        if wasted == 0:
            buckets[0]["count"] += 1
        elif wasted <= 4096:
            buckets[1]["count"] += 1
        elif wasted <= 64 * 1024:
            buckets[2]["count"] += 1
        elif wasted <= 1024 * 1024:
            buckets[3]["count"] += 1
        else:
            buckets[4]["count"] += 1
    result = {
        "path": p,
        "cluster_bytes": cluster,
        "files": files,
        "truncated": truncated,
        "total_logical": total_logical,
        "total_occupied": total_occupied,
        "total_slack": total_slack,
        "waste_pct": round(total_slack * 100 / total_occupied, 2) if total_occupied else 0.0,
        "buckets": buckets,
        "sampled_at": _now_iso(),
        "cached": False,
    }
    with _slack_lock:
        if len(_slack_cache) >= SLACK_CACHE_MAX:
            _slack_cache.clear()                 # wholesale reset, like _LOCALIZED_CACHE_MAX
        _slack_cache[p] = result
    return result


# ---------------------------------------------------------------- extents


class STARTING_VCN(ctypes.Structure):
    _fields_ = [("StartingVcn", ctypes.c_longlong)]


def extents(path: str) -> dict:
    """FSCTL_GET_RETRIEVAL_POINTERS run chain for one file. Admin-gated in
    practice: the open uses an attributes-only handle, but the FSCTL itself
    is what Windows denies on a non-admin token — so the win32 code of the
    failing call decides restricted vs pass-through (fswatch lesson)."""
    p = _norm(path)
    if not os.path.exists(p):
        raise NotFoundError("The path does not exist", {"path": p})
    handle = kernel32.CreateFileW(
        p, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None,
        OPEN_EXISTING, 0, None,
    )
    if handle == INVALID_HANDLE or handle is None:
        code = _win_err()
        if code == ERROR_ACCESS_DENIED:
            return {"restricted": True, "path": p, "runs": []}
        raise MoslabError(_win32_open_error(code), "The file cannot be opened",
                          {"win32": code})
    runs: list[dict] = []
    try:
        vcn = 0
        for _round in range(64):                 # bounded: huge files stop the walk
            outsize = 16 + 16 * 512
            outbuf = ctypes.create_string_buffer(outsize)
            returned = ctypes.c_uint32(0)
            inbuf = STARTING_VCN(vcn)
            ok = kernel32.DeviceIoControl(
                handle, FSCTL_GET_RETRIEVAL_POINTERS,
                ctypes.byref(inbuf), ctypes.sizeof(inbuf),
                outbuf, outsize, ctypes.byref(returned), None,
            )
            if not ok:
                code = _win_err()
                if code == ERROR_ACCESS_DENIED and _round == 0 and not runs:
                    return {"restricted": True, "path": p, "runs": []}
                if code == ERROR_INVALID_PARAMETER and _round == 0 and not runs:
                    # resident file: no cluster allocation to report
                    return {"restricted": False, "path": p, "runs": [], "resident": True}
                if code != ERROR_MORE_DATA:
                    raise MoslabError("query_failed", "DeviceIoControl failed",
                                      {"win32": code, "ioctl": "0x90073"})
                # ERROR_MORE_DATA: returned bytes are still valid, continue from NextVcn
            data = outbuf.raw[:returned.value]
            if len(data) < 24:
                break
            next_vcn = struct.unpack_from("<q", data, 0)[0]
            count = (len(data) - 16) // 16
            for i in range(count):
                pair_vcn, lcn = struct.unpack_from("<qq", data, 16 + i * 16)
                # the first pair's VCN is relative to the requested StartingVcn;
                # the rest are absolute
                abs_vcn = vcn + pair_vcn if i == 0 else pair_vcn
                runs.append({"vcn": abs_vcn, "lcn": lcn,
                             "kind": "sparse" if lcn < 0 else "data"})
            vcn = next_vcn
            if ok and vcn >= 0:
                break                            # complete run chain in one call
    finally:
        kernel32.CloseHandle(handle)

    for i, r in enumerate(runs):
        nxt = runs[i + 1]["vcn"] if i + 1 < len(runs) else None
        if nxt is not None and nxt > r["vcn"]:
            r["clusters"] = nxt - r["vcn"]

    data_runs = [r for r in runs if r["kind"] == "data"]
    return {
        "restricted": False,
        "path": p,
        "runs": runs,
        "resident": False,
        "fragments": len(data_runs),
        "fragmented": len(data_runs) > 1,
    }
