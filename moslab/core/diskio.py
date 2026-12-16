# -*- coding: utf-8 -*-
"""Physical drives lab core (MOS 5.4.1 + 5.4.4 + 5.4.5).

drives(): enumerate \\\\.\\PhysicalDriveN and query per drive
- IOCTL_DISK_GET_DRIVE_GEOMETRY_EX: cylinders / tracks / sectors / bytes per
  sector and the true size. The handle is opened with dwDesiredAccess = 0, so
  geometry works without elevation.
- IOCTL_STORAGE_QUERY_PROPERTY (StorageDeviceProperty): bus type + vendor /
  product / serial descriptor. Same zero-access handle.
Session-cached with force.

health(index): one drive's health page, admin-gated by nature (the handle
needs GENERIC_READ; access denied maps to the neutral restricted reply)
- NVMe: IOCTL_STORAGE_QUERY_PROPERTY with StorageDeviceProtocolSpecificProperty
  (protocol NVMe, log page 0x02) -> the 512-byte Health Information log
  (critical warning, temperature, spare, percentage used, data units, media
  and error-log counters).
- ATA/SATA: SMART_RCV_DRIVE_DATA with SMART READ ATTRIBUTES (0xB0/0x4F/0xC2,
  features 0xDA) first, the USB SAT channel (SCSI PASS-THROUGH + ATA
  PASS-THROUGH(12), CDB 0xA1) as the fallback -> the 512-byte attribute
  sector parsed into 30 (id, flags, value, worst, raw) rows, plus the
  thresholds sector (0xD0), the temperature word (0xC2/0xBE) and a
  CrystalDiskInfo-style status judgment (good / caution / bad / unknown)
  with structured reasons. Same rules for NVMe: critical warning or spare
  below threshold is bad, spare at the threshold or life <= 10 is caution.
- Neither applies (exotic bridges etc.) -> unsupported reply. Feasibility was
  verified live; every failure path degrades to a neutral shape.

drives() also maps every drive letter onto its physical disk with
IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS (zero-access handles).

write_semantics(chunks, chunk_kb): four write paths over the same scratch
file, QPC-timed (5.4.5 stable storage, small run):
- buffered: plain CreateFile + WriteFile, close without flush
- write_through: FILE_FLAG_WRITE_THROUGH
- no_buffering: FILE_FLAG_NO_BUFFERING with sector-aligned chunk + offsets
  (the buffer comes from VirtualAlloc, page-aligned as the OS demands)
- atomic: temp file + FlushFileBuffers + MoveFileExW(REPLACE_EXISTING)
Each run rewrites the same target; total bytes = chunks * chunk_kb.
"""
from __future__ import annotations

import ctypes
import tempfile
import threading
import time
from ctypes import wintypes
from pathlib import Path

from moslab.core.errors import MoslabError, NotFoundError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

GENERIC_READ = 0x80000000
FILE_SHARE_READ = 0x1
FILE_SHARE_WRITE = 0x2
FILE_SHARE_DELETE = 0x4
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
FILE_FLAG_WRITE_THROUGH = 0x80000000
FILE_FLAG_NO_BUFFERING = 0x20000000
MOVEFILE_REPLACE_EXISTING = 0x1
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

def _ctl(dev: int, func: int, method: int = 0, access: int = 0) -> int:
    return (dev << 16) | (access << 14) | (func << 2) | method

IOCTL_DISK_GET_DRIVE_GEOMETRY_EX = _ctl(0x00000007, 0x0028)
# func 0x0500 — a wrong function code yields an undefined ioctl that fails
# with ERROR_INVALID_FUNCTION (1) for EVERY query; this was the real root
# cause behind all storage probes failing with win32 1 (2026-12-14)
IOCTL_STORAGE_QUERY_PROPERTY = _ctl(0x0000002D, 0x0500)
SMART_RCV_DRIVE_DATA = _ctl(0x00000007, 0x0022, 0, 3)   # 0x7C088 (ntdddisk: func 0x22)
# 0x4D004 — CTL_CODE(4, 0x0401, METHOD_BUFFERED, FILE_READ|FILE_WRITE). The old
# value built the DIRECT code (func 0x0405, 0x4D014) under this name; every
# pass-through then failed with win32 87 because the SPT (non-DIRECT)
# structure was sent under a DIRECT ioctl (2026-12-16 USB-bridge SAT probe)
IOCTL_SCSI_PASS_THROUGH = _ctl(0x00000004, 0x0401, 0, 3)
# func is 0x0000 — empirically verified on a live C: handle (2026-12-14):
# 0x560000 returns extents, 0x560080 (func 0x20) fails with win32 1
IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS = _ctl(0x00000056, 0x0000)
SCSI_IOCTL_DATA_IN = 0x40
FSCTL_SET_COMPRESSION = _ctl(0x00000009, 0x0010, 0, 3)
COMPRESSION_FORMAT_NONE = 0
ERROR_IO_PENDING = 997
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x102
FILE_FLAG_SEQUENTIAL_SCAN = 0x08000000
FILE_FLAG_OVERLAPPED = 0x40000000

STORAGE_PROTOCOL_TYPE_NVME = 3   # CDI TStroageProtocolType: Scsi 1, Ata 2, Nvme 3
STORAGE_ADAPTER_PROTOCOL_SPECIFIC_PROPERTY = 49
STORAGE_DEVICE_PROTOCOL_SPECIFIC_PROPERTY = 50
NVME_DATATYPE_LOG_PAGE = 2
NVME_LOG_PAGE_HEALTH_INFO = 2
StorageDeviceProperty = 0
# the 40-byte protocol specific struct (RequestValue/SubValue/Offset/Length/
# FixedProtocolReturnData/Reserved), and its data offset inside the query
_PROTOCOL_SPECIFIC_SIZE = 40
_PROTOCOL_QUERY_TOTAL = 8 + _PROTOCOL_SPECIFIC_SIZE + 4096
_PROTOCOL_DATA_AT = 8 + _PROTOCOL_SPECIFIC_SIZE

BUS_NAMES = {
    1: "SCSI", 2: "ATAPI", 3: "ATA", 4: "SMARTFD", 5: "Virtual",
    6: "FileBacked", 7: "Spaces", 8: "SD", 9: "MMC", 10: "SATA",
    11: "USB", 12: "SAS", 17: "NVMe",
}

MAX_DRIVES = 16
MAX_CHUNKS = 512
MIN_CHUNKS = 8
CHUNK_KB_CHOICES = (4, 16, 64, 256, 1024)

kernel32.CreateFileW.argtypes = (
    wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
    wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
kernel32.CreateFileW.restype = ctypes.c_void_p
kernel32.DeviceIoControl.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
    wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
    wintypes.LPVOID)
kernel32.DeviceIoControl.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.FlushFileBuffers.argtypes = (wintypes.HANDLE,)
kernel32.FlushFileBuffers.restype = wintypes.BOOL
kernel32.QueryPerformanceCounter.argtypes = (ctypes.POINTER(wintypes.LARGE_INTEGER),)
kernel32.QueryPerformanceCounter.restype = wintypes.BOOL
kernel32.VirtualAlloc.argtypes = (
    wintypes.LPVOID, ctypes.c_size_t, wintypes.DWORD, wintypes.DWORD)
kernel32.VirtualAlloc.restype = ctypes.c_void_p
kernel32.VirtualFree.argtypes = (wintypes.LPVOID, ctypes.c_size_t, wintypes.DWORD)
kernel32.VirtualFree.restype = wintypes.BOOL
kernel32.MoveFileExW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD)
kernel32.MoveFileExW.restype = wintypes.BOOL
kernel32.WriteFile.argtypes = (
    wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID)
kernel32.WriteFile.restype = wintypes.BOOL
kernel32.SetFilePointer.argtypes = (
    wintypes.HANDLE, wintypes.LONG, ctypes.POINTER(wintypes.LONG), wintypes.DWORD)
kernel32.SetFilePointer.restype = wintypes.DWORD
kernel32.GetLogicalDrives.argtypes = ()
kernel32.GetLogicalDrives.restype = wintypes.DWORD
kernel32.CreateEventW.argtypes = (
    wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR)
kernel32.CreateEventW.restype = wintypes.HANDLE
kernel32.WaitForMultipleObjects.argtypes = (
    wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE), wintypes.BOOL, wintypes.DWORD)
kernel32.WaitForMultipleObjects.restype = wintypes.DWORD
kernel32.CancelIoEx.argtypes = (wintypes.HANDLE, wintypes.LPVOID)
kernel32.CancelIoEx.restype = wintypes.BOOL
kernel32.SetFilePointerEx.argtypes = (
    wintypes.HANDLE, ctypes.c_longlong, ctypes.POINTER(ctypes.c_longlong), wintypes.DWORD)
kernel32.SetFilePointerEx.restype = wintypes.BOOL
kernel32.SetEndOfFile.argtypes = (wintypes.HANDLE,)
kernel32.SetEndOfFile.restype = wintypes.BOOL
kernel32.GetDiskFreeSpaceExW.argtypes = (
    wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_ulonglong),
    ctypes.POINTER(ctypes.c_ulonglong), ctypes.POINTER(ctypes.c_ulonglong))
kernel32.GetDiskFreeSpaceExW.restype = wintypes.BOOL


def _qpc() -> int:
    v = wintypes.LARGE_INTEGER()
    kernel32.QueryPerformanceCounter(ctypes.byref(v))
    return v.value


def _qpc_hz() -> int:
    f = wintypes.LARGE_INTEGER()
    kernel32.QueryPerformanceFrequency(ctypes.byref(f))
    return f.value


def _ms(t0: int, t1: int) -> float:
    return round((t1 - t0) * 1000.0 / _qpc_hz(), 3)


class _DISK_GEOMETRY(ctypes.Structure):
    _fields_ = [
        ("Cylinders", wintypes.LARGE_INTEGER),
        ("MediaType", wintypes.DWORD),
        ("TracksPerCylinder", wintypes.DWORD),
        ("SectorsPerTrack", wintypes.DWORD),
        ("BytesPerSector", wintypes.DWORD),
    ]


class _DISK_GEOMETRY_EX(ctypes.Structure):
    _fields_ = [
        ("Geometry", _DISK_GEOMETRY),
        ("DiskSize", wintypes.LARGE_INTEGER),
        ("Data", ctypes.c_ubyte * 1),
    ]


class _STORAGE_PROPERTY_QUERY(ctypes.Structure):
    _fields_ = [
        ("PropertyId", wintypes.DWORD),
        ("QueryType", wintypes.DWORD),
        ("AdditionalParameters", ctypes.c_ubyte * 64),
    ]


class _SENDCMDINPARAMS(ctypes.Structure):
    _fields_ = [
        ("cBufferSize", wintypes.DWORD),
        ("bFeaturesReg", ctypes.c_ubyte),
        ("bSectorCountReg", ctypes.c_ubyte),
        ("bSectorNumberReg", ctypes.c_ubyte),
        ("bCylLowReg", ctypes.c_ubyte),
        ("bCylHighReg", ctypes.c_ubyte),
        ("bDriveHeadReg", ctypes.c_ubyte),
        ("bCommandReg", ctypes.c_ubyte),
        ("bIdeReserved", ctypes.c_ubyte),
        ("bDriveNumber", ctypes.c_ubyte),
        ("bReserved", ctypes.c_ubyte * 3),
        ("dwReserved", wintypes.DWORD * 4),
        ("bBuffer", ctypes.c_ubyte * 512),
    ]


class _SENDCMDOUTPARAMS(ctypes.Structure):
    _fields_ = [
        ("cBufferSize", wintypes.DWORD),
        ("bDriverError", ctypes.c_ubyte),
        ("bIdeError", ctypes.c_ubyte),
        ("bReserved", ctypes.c_ubyte * 2),
        ("dwReserved", wintypes.DWORD * 2),
        ("bBuffer", ctypes.c_ubyte * 512),
    ]


class _SCSI_PASS_THROUGH(ctypes.Structure):
    _fields_ = [
        ("Length", wintypes.USHORT),              # 0
        ("ScsiStatus", ctypes.c_ubyte),           # 2
        ("PathId", ctypes.c_ubyte),               # 3
        ("TargetId", ctypes.c_ubyte),             # 4
        ("Lun", ctypes.c_ubyte),                  # 5
        ("CdbLength", ctypes.c_ubyte),            # 6
        ("SenseInfoLength", ctypes.c_ubyte),      # 7
        ("DataIn", ctypes.c_ubyte),               # 8
        ("DataTransferLength", wintypes.DWORD),   # 12
        ("TimeOutValue", wintypes.DWORD),         # 16
        ("DataBuffer", ctypes.c_void_p),          # 24
        ("SenseInfoOffset", wintypes.DWORD),      # 32
        ("DataBufferOffset", wintypes.DWORD),     # 36
        ("Cdb", ctypes.c_ubyte * 16),             # 40
    ]


class _DISK_EXTENT(ctypes.Structure):
    _fields_ = [
        ("DiskNumber", wintypes.DWORD),
        ("StartingOffset", wintypes.LARGE_INTEGER),
        ("ExtentLength", wintypes.LARGE_INTEGER),
    ]


class _VOLUME_DISK_EXTENTS(ctypes.Structure):
    _fields_ = [
        ("NumberOfDiskExtents", wintypes.DWORD),
        ("Extents", _DISK_EXTENT * 16),
    ]


def _open_drive(index: int, access: int = 0):
    path = rf"\\.\PHYSICALDRIVE{index}"
    h = kernel32.CreateFileW(path, access,
                             FILE_SHARE_READ | FILE_SHARE_WRITE,
                             None, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
    if h in (None, INVALID_HANDLE_VALUE):
        err = ctypes.get_last_error()
        if err == 5:
            raise MoslabError("access_denied",
                              "The drive handle requires an elevated token",
                              {"index": index, "win32": err})
        raise NotFoundError("The physical drive does not exist",
                            {"index": index, "win32": err})
    return h


def _ioctl(h, code: int, inbuf, outlen: int):
    out = ctypes.create_string_buffer(outlen)
    ret = wintypes.DWORD(0)
    in_raw = bytes(inbuf) if inbuf is not None else None
    in_len = len(in_raw) if in_raw is not None else 0
    ok = kernel32.DeviceIoControl(h, code, in_raw, in_len, out, outlen,
                                  ctypes.byref(ret), None)
    if not ok:
        # 4-arg form so e.winerror carries the real code (plain OSError(int)
        # leaves errno/winerror None on CPython)
        werr = ctypes.get_last_error()
        raise OSError(werr, "DeviceIoControl failed", None, werr)
    return out, ret.value


def _geometry(h) -> dict:
    out, _ = _ioctl(h, IOCTL_DISK_GET_DRIVE_GEOMETRY_EX, None,
                    ctypes.sizeof(_DISK_GEOMETRY_EX) + 16)
    g = _DISK_GEOMETRY_EX.from_buffer(out)
    geo = g.Geometry
    return {
        "cylinders": int(geo.Cylinders),
        "tracks_per_cylinder": int(geo.TracksPerCylinder),
        "sectors_per_track": int(geo.SectorsPerTrack),
        "bytes_per_sector": int(geo.BytesPerSector),
        "size_bytes": int(g.DiskSize),
    }


def _descriptor(h) -> dict:
    # CDI sends exactly sizeof(STORAGE_PROPERTY_QUERY) = 8 bytes for the
    # standard device property (AtaSmart.cpp:2139). Anything longer is
    # rejected with ERROR_INVALID_FUNCTION even on an elevated handle
    # (12 bytes were tried first — the win32 1 in the field report).
    out, _ = _ioctl(h, IOCTL_STORAGE_QUERY_PROPERTY, bytes(8), 4096)
    size = int.from_bytes(out.raw[4:8], "little")
    if size < 36:
        return {}
    bus = out.raw[28]
    def _str(offset_field: int) -> str:
        off = int.from_bytes(out.raw[offset_field:offset_field + 4], "little")
        if not off or off >= size:
            return ""
        end = out.raw.find(b"\x00", off, size)
        return out.raw[off:end].decode("utf-8", "replace").strip()
    return {
        "bus": BUS_NAMES.get(bus, f"type {bus}"),
        "bus_code": int(bus),
        "vendor": _str(12),      # VendorIdOffset
        "product": _str(16),     # ProductIdOffset
        "revision": _str(20),    # ProductRevisionOffset
        "serial": _str(24),      # SerialNumberOffset
    }


# ------------------------------------------------------------- drives

_DRV_LOCK = threading.Lock()
_DRV_CACHE: dict | None = None


def _wmi_disk_rows() -> dict:
    """Win32_DiskDrive as the no-elevation descriptor source (model / serial /
    interface). Serial numbers from WMI may carry padding spaces."""
    import win32com.client
    wmi = win32com.client.GetObject(r"winmgmts:\\.\root\cimv2")
    rows = {}
    for it in wmi.InstancesOf("Win32_DiskDrive"):
        try:
            idx = int(it.Properties_("Index").Value)
        except (TypeError, ValueError):
            continue
        rows[idx] = it
    return rows


def _wmi_field(it, name: str) -> str:
    try:
        v = it.Properties_(name).Value
    except Exception:
        return ""
    return str(v).strip() if v is not None else ""


def _volume_map() -> dict:
    """Physical disk index -> the volume letters hosted on it, via
    IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS on every drive letter (zero-access
    handles, no elevation needed)."""
    m: dict = {}
    bits = kernel32.GetLogicalDrives()
    for i in range(26):
        if not bits & (1 << i):
            continue
        letter = chr(ord("A") + i)
        h = kernel32.CreateFileW(rf"\\.\{letter}:", 0,
                                 FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                 None, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
        if h in (None, INVALID_HANDLE_VALUE):
            continue
        try:
            out, _ = _ioctl(h, IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS, None,
                            ctypes.sizeof(_VOLUME_DISK_EXTENTS) + 64)
            v = _VOLUME_DISK_EXTENTS.from_buffer(out)
            for e in range(min(v.NumberOfDiskExtents, len(v.Extents))):
                m.setdefault(v.Extents[e].DiskNumber, []).append(f"{letter}:")
        except OSError:
            continue
        finally:
            kernel32.CloseHandle(h)
    return m


def drives(force: bool = False) -> dict:
    global _DRV_CACHE
    with _DRV_LOCK:
        if _DRV_CACHE is not None and not force:
            return _DRV_CACHE
        wmi_rows = {}
        volmap = _volume_map()
        items = []
        for idx in range(MAX_DRIVES):
            try:
                h = _open_drive(idx, 0)
            except NotFoundError:
                break
            except MoslabError:
                continue   # an unopenable drive is skipped, enumeration continues
            try:
                info = {"index": idx, "path": rf"\\.\PHYSICALDRIVE{idx}"}
                try:
                    info.update(_geometry(h))
                except OSError:
                    # a geometry ioctl failure is a per-drive dead end, not a
                    # page-wide error: skip the drive, enumeration continues
                    continue
                # descriptor: the ioctl needs a read handle (elevated); WMI
                # Win32_DiskDrive is the no-elevation fallback. Some buses
                # (USB towers among them) reject STORAGE_QUERY_PROPERTY even
                # on a readable handle — degrade to the WMI row, never 500.
                try:
                    hr = _open_drive(idx, GENERIC_READ | 0x40000000)
                except MoslabError:
                    hr = None
                if hr is not None:
                    try:
                        info.update(_descriptor(hr))
                    except OSError:
                        pass
                    finally:
                        kernel32.CloseHandle(hr)
                if "bus" not in info:
                    if not wmi_rows:
                        wmi_rows = _wmi_disk_rows()
                    it = wmi_rows.get(idx)
                    # Win32_DiskDrive InterfaceType reports SCSI for internal
                    # NVMe/SATA on current builds: only the removable-family
                    # values carry information, the rest stays blank
                    iface = _wmi_field(it, "InterfaceType") if it else ""
                    info["bus"] = iface if iface in ("USB", "1394") else ""
                    info["bus_code"] = None
                    info["model"] = _wmi_field(it, "Model") if it else ""
                    info["serial"] = _wmi_field(it, "SerialNumber") if it else ""
                    info["vendor"] = ""
                    info["product"] = ""
                    info["revision"] = ""
                    info["desc_restricted"] = True
                info["volumes"] = volmap.get(idx, [])
                items.append(info)
            finally:
                kernel32.CloseHandle(h)
        _DRV_CACHE = {"items": items, "count": len(items),
                      "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
        return _DRV_CACHE


# ------------------------------------------------------------- health

def _nvme_health(h) -> dict:
    """NVMe health log page via IOCTL_STORAGE_QUERY_PROPERTY protocol query.
    The kernel's expected buffer layout is not documented precisely enough to
    trust one reading, so this walks a fallback ladder of byte layouts, all
    anchored on CDI's real-world behavior (AtaSmart.cpp:9023):
    - CDI layout: 8-byte query header + 40-byte protocol struct (DWORD
      offset/length fields), data offset 40, adapter property 49;
    - MS canonical: STORAGE_PROTOCOL_SPECIFIC_DATA is 48 bytes (DWORDLONG
      offset/length), data offset 48, device property 50;
    - both structs also tried anchored directly at AdditionalParameters
      (offset 4) and with SubValue 0xFFFFFFFF.
    First ioctl that succeeds wins; every failure's win32 code is collected
    into the unsupported detail so a field report pins the layout."""

    def _build(prop_id: int, struct_at: int, ssize: int, data_off: int,
               sub: int) -> bytearray:
        buf = bytearray(struct_at + ssize + 4096)
        buf[0:4] = int(prop_id).to_bytes(4, "little")     # PropertyId
        buf[4:8] = int(0).to_bytes(4, "little")           # QueryType / AdditionalParameters[0]
        ps = struct_at
        buf[ps:ps + 4] = int(STORAGE_PROTOCOL_TYPE_NVME).to_bytes(4, "little")
        buf[ps + 4:ps + 8] = int(NVME_DATATYPE_LOG_PAGE).to_bytes(4, "little")
        buf[ps + 8:ps + 12] = int(NVME_LOG_PAGE_HEALTH_INFO).to_bytes(4, "little")
        buf[ps + 12:ps + 16] = int(sub).to_bytes(4, "little")
        # ProtocolDataOffset / ProtocolDataLength: DWORD (CDI 40B struct) or
        # DWORDLONG (MS 48B struct), relative to the struct start
        field_len = 8 if ssize == 48 else 4
        buf[ps + 16:ps + 16 + field_len] = int(data_off).to_bytes(field_len, "little")
        buf[ps + 16 + field_len:ps + 16 + 2 * field_len] = (4096).to_bytes(field_len, "little")
        return buf

    def _attempt(prop_id: int, struct_at: int, ssize: int, data_off: int,
                 sub: int) -> bytes:
        buf = _build(prop_id, struct_at, ssize, data_off, sub)
        total = len(buf)
        out, _ = _ioctl(h, IOCTL_STORAGE_QUERY_PROPERTY, buf, total)
        at = struct_at + data_off
        return out.raw[at:at + 512]

    # (prop_id, struct_at, ssize, data_off, sub) — CDI-first, MS canonical next
    LADDER = [
        (49, 8, 40, 40, 0x00000000),
        (49, 8, 40, 40, 0xFFFFFFFF),
        (50, 8, 40, 40, 0x00000000),
        (50, 8, 48, 48, 0x00000000),
        (50, 8, 48, 48, 0xFFFFFFFF),
        (49, 8, 48, 48, 0x00000000),
        (50, 4, 48, 48, 0x00000000),
        (49, 4, 40, 40, 0x00000000),
    ]
    errors: list[str] = []
    raw = None
    for prop_id, struct_at, ssize, data_off, sub in LADDER:
        try:
            raw = _attempt(prop_id, struct_at, ssize, data_off, sub)
            break
        except OSError as e:
            # winerror carries the raw win32 code (errno is the winerror→errno
            # mapping CPython derives on Windows)
            code = getattr(e, "winerror", None) or getattr(e, "errno", None) or "?"
            errors.append(f"p{prop_id}@{struct_at}/s{ssize}/sub{sub & 0xFFFFFFFF:08x}:w{code}")
    if raw is None:
        raise OSError(1, "; ".join(errors) or "all layouts failed")

    def u(off: int, n: int = 1) -> int:
        return int.from_bytes(raw[off:off + n], "little")
    temp_k = u(1, 2)
    payload = {
        "kind": "nvme",
        "critical_warning": u(0),
        "temperature_c": temp_k - 273 if 150 <= temp_k <= 500 else None,
        "available_spare_pct": u(3),
        "available_spare_threshold": u(4),
        "percentage_used": u(5),
        "data_units_read_bytes": u(32, 16) * 512000,
        "data_units_written_bytes": u(48, 16) * 512000,
        "power_on_hours": u(120, 8),
        "power_cycles": u(112, 8),
        "unsafe_shutdowns": u(128, 8),
        "media_errors": u(136, 8),
        "error_log_entries": u(144, 8),
    }
    payload["status"], payload["reasons"] = _judge_nvme(payload)
    return payload


def _smart_health(h) -> dict:
    """SMART page: attributes + thresholds + identify info + temperature +
    the CDI-style status judgment. Raises through to the caller so the NVMe
    fallback can run when the sector path is dead."""
    data = _smart_attrs(h)
    attrs = data["attrs"]
    thr = _smart_thresholds(h)
    ident = _sat_identify(h)
    # SSD: word 217 (nominal rotational rate) when the identify is available,
    # the vendor life attribute presence otherwise (no identify channel)
    if ident is not None:
        is_ssd = ident["is_ssd"]
    else:
        is_ssd = any(a["id"] in _SSD_LIFE_IDS for a in attrs)
    status, reasons = _judge_smart(attrs, thr, is_ssd)
    out = {"kind": "smart", "attrs": attrs, "thresholds": thr,
           "temperature_c": _smart_temperature(attrs),
           "status": status, "reasons": reasons, "is_ssd": is_ssd}
    if ident is not None:
        out["identify"] = ident
        amap = {a["id"]: a for a in attrs}
        # 0xF1/0xF2 host totals (vendor raw LBA counts; 241 written, 242 read)
        for key, aid in (("host_writes_lba", 0xF1), ("host_reads_lba", 0xF2)):
            if aid in amap:
                out[key] = amap[aid]["raw"]
    return out


_SMART_NAMES = {
    0x01: "Read Error Rate", 0x02: "Throughput Performance",
    0x03: "Spin-Up Time", 0x04: "Start/Stop Count",
    0x05: "Reallocated Sectors", 0x06: "Read Channel Margin",
    0x07: "Seek Error Rate", 0x09: "Power-On Hours",
    0x0A: "Spin Retry Count", 0x0C: "Power Cycle Count",
    0xB8: "End-to-End Error", 0xBB: "Reported Uncorrectable",
    0xBC: "Command Timeout", 0xBD: "Disk Shift",
    0xBE: "Airflow Temperature", 0xBF: "G-Sense Error Rate",
    0xC0: "Power-Off Retract", 0xC1: "Load Cycle Count",
    0xC2: "Temperature", 0xC3: "Hardware ECC Recovered",
    0xC4: "Reallocation Count", 0xC5: "Current Pending Sectors",
    0xC6: "Uncorrectable Sectors", 0xC7: "UltraDMA CRC Errors",
    0xC9: "Write Error Rate",
}


def _sat_cdb(h, cdb: bytes) -> bytes:
    """One SCSI PASS-THROUGH round trip with a prebuilt ATA CDB; returns the
    512-byte data sector."""
    spt_size = ctypes.sizeof(_SCSI_PASS_THROUGH)   # 56 on x64
    data_off = 96
    total = data_off + 512
    buf = ctypes.create_string_buffer(total)
    spt = _SCSI_PASS_THROUGH.from_buffer(buf)
    spt.Length = spt_size
    spt.CdbLength = len(cdb)
    spt.SenseInfoLength = 32
    spt.DataIn = SCSI_IOCTL_DATA_IN
    spt.DataTransferLength = 512
    spt.TimeOutValue = 30
    spt.SenseInfoOffset = spt_size
    spt.DataBufferOffset = data_off
    for i, b in enumerate(cdb):
        spt.Cdb[i] = b
    out, _ = _ioctl(h, IOCTL_SCSI_PASS_THROUGH, buf, total)
    if out.raw[2] != 0:                # ScsiStatus != GOOD
        raise OSError(out.raw[2])
    return out.raw[data_off:data_off + 512]


def _sat_ata_in(h, features: int, command: int = 0xB0, lba_mid: int = 0x4F,
                lba_high: int = 0xC2, device: int = 0xA0) -> bytes:
    """ATA register read over the SAT channel (CrystalDiskInfo's USB path):
    ATA PASS-THROUGH(12) first, (16) as the fallback — real bridges implement
    one or the other. Returns the 512-byte data sector."""
    try:
        cdb = bytes([0xA1,        # ATA PASS-THROUGH (12)
                     0x09,        # protocol PIO data-in
                     0x0C,        # byt_blok + t_dir data-in
                     features, 1, 0x00, lba_mid, lba_high, device, command,
                     0, 0])
        return _sat_cdb(h, cdb)
    except OSError:
        cdb = bytes([0x85,        # ATA PASS-THROUGH (16)
                     0x08,        # protocol PIO data-in
                     0x88,        # byt_blok + t_dir data-in
                     0x00, features,
                     0x00, 1,     # sector count (hi, lo)
                     0x00, 0x00,  # lba low (hi, lo)
                     0x00, lba_mid,
                     0x00, lba_high,
                     device, command, 0])
        return _sat_cdb(h, cdb)


def _smart_rcv_sector(h, features: int) -> bytes:
    """SMART_RCV_DRIVE_DATA with the SMART register set; returns the 512-byte
    data sector. Driver errors surface as OSError so the SAT fallback can
    take over."""
    cin = _SENDCMDINPARAMS()
    cin.cBufferSize = 512
    cin.bFeaturesReg = features
    cin.bSectorCountReg = 1
    cin.bSectorNumberReg = 1
    cin.bCylLowReg = 0x4F
    cin.bCylHighReg = 0xC2
    cin.bDriveHeadReg = 0xA0
    cin.bCommandReg = 0xB0             # SMART
    cin.bDriveNumber = 0
    out, _ = _ioctl(h, SMART_RCV_DRIVE_DATA, cin, ctypes.sizeof(_SENDCMDOUTPARAMS) + 16)
    if out.raw[4] != 0:                # DriverStatus.bDriverError
        raise OSError(out.raw[4])
    return out.raw[16:16 + 512]


def _smart_sector(h, features: int) -> bytes:
    """One SMART data sector: the legacy RCV ioctl first, the SAT channel as
    the USB-bridge fallback."""
    try:
        return _smart_rcv_sector(h, features)
    except OSError:
        return _sat_ata_in(h, features)


def _sat_identify(h) -> dict | None:
    """ATA IDENTIFY DEVICE (0xEC) over SAT — the disk-information panel data:
    model, serial, firmware, nominal size, rotation rate (word 217, 0x0001 =
    no rotation -> SSD) and the enabled feature flags. None when the bridge
    rejects both CDB widths or the reply is garbage."""
    try:
        sector = _sat_ata_in(h, 0x00, command=0xEC, lba_mid=0, lba_high=0)
    except (OSError, MoslabError):
        return None

    def w(i: int) -> int:
        return int.from_bytes(sector[2 * i:2 * i + 2], "little")

    def swapped(i0: int, i1: int) -> str:
        raw = bytearray()
        for i in range(i0, i1 + 1):        # ATA strings are byte-swapped pairs
            raw += sector[2 * i:2 * i + 2][::-1]
        return raw.decode("ascii", "replace").replace("\x00", "").strip()

    model = swapped(27, 46)
    if not model:
        return None
    lba48 = w(100) | (w(101) << 16) | (w(102) << 32) | (w(103) << 48)
    lba28 = w(60) | (w(61) << 16)
    lba = lba48 if lba48 > 0 else lba28
    rot = w(217)
    return {
        "model": model,
        "serial": swapped(10, 19),
        "firmware": swapped(23, 26),
        "capacity_bytes": lba * 512 if lba > 0 else None,
        "rotation_rpm": None if rot == 1 else (rot or None),
        "is_ssd": rot == 1,
        "features": {
            "smart_enabled": bool(w(85) & 0x0001),
            "write_cache_enabled": bool(w(85) & 0x0020),
            "read_ahead_enabled": bool(w(85) & 0x0040),
            "apm_supported": bool(w(83) & 0x0008),
            "apm_enabled": bool(w(86) & 0x0008),
        },
    }


def _smart_attrs(h) -> dict:
    sector = _smart_sector(h, 0xDA)    # SMART READ ATTRIBUTES
    if int.from_bytes(sector[0:2], "little") != 0x00A5:
        raise MoslabError("smart_failed", "The SMART attribute sector is malformed")
    attrs = []
    for i in range(30):
        off = 2 + i * 12
        aid = sector[off]
        if not aid:
            continue
        attrs.append({
            "id": aid,
            "name": _SMART_NAMES.get(aid, f"Attribute 0x{aid:02X}"),
            "value": sector[off + 3],
            "worst": sector[off + 4],
            "raw": int.from_bytes(sector[off + 5:off + 13], "little"),
        })
    if not attrs:
        raise MoslabError("smart_failed", "The SMART attribute sector is empty")
    return {"kind": "smart", "attrs": attrs}


def _smart_thresholds(h) -> dict:
    """Attribute thresholds sector (SMART READ THRESHOLDS, 0xD0). Entries at
    2+i*12 carry (id, threshold); a failed or unreadable sector returns {}
    and the judge degrades the status to unknown."""
    try:
        sector = _smart_sector(h, 0xD0)
    except (OSError, MoslabError):
        return {}
    thr = {}
    for i in range(30):
        off = 2 + i * 12
        aid = sector[off]
        if aid:
            thr[aid] = sector[off + 1]
    return thr


def _smart_temperature(attrs) -> int | None:
    """0xC2 first, 0xBE as the airflow fallback; raw word 0 with 1..99 is a
    plausible Celsius reading."""
    amap = {a["id"]: a for a in attrs}
    for aid in (0xC2, 0xBE):
        a = amap.get(aid)
        if a:
            word0 = a["raw"] & 0xFFFF
            if 1 <= word0 <= 99:
                return word0
    return None


# CDI's generic attribute set: value below threshold means bad
_GENERIC_SMART_IDS = (set(range(0x01, 0x0E)) | {0x16, 0xBB, 0xBC, 0xBD}
                      | set(range(0xBF, 0xC2)) | set(range(0xC3, 0xD2))
                      | {0xD3, 0xD4} | set(range(0xDC, 0xE5))
                      | {0xE6, 0xE7, 0xF0, 0xFA, 0xFE})
# vendor-specific remaining-life attributes across SSD vendors
_SSD_LIFE_IDS = {0xA9, 0xAD, 0xB1, 0xCA, 0xE7, 0xE9}
_SECTOR_IDS = (0x05, 0xC5, 0xC6)       # reallocated / pending / uncorrectable


def _judge_smart(attrs, thresholds, is_ssd) -> tuple[str, list]:
    """CDI CheckDiskStatus rules on the parsed sector: a generic attribute
    below its threshold is bad; the 05/C5/C6 counters (raw low 16 bits)
    against the per-model threshold (default 1) are a caution on HDDs; SSD
    life attributes: 0 is bad, <=10 is caution. An unreadable or barely
    covering threshold sector degrades the status to unknown."""
    reasons = []
    amap = {a["id"]: a for a in attrs}
    trusted = bool(thresholds) and \
        sum(1 for aid in amap if aid in thresholds) * 2 >= max(len(amap), 1)
    bad = caution = False
    if trusted:
        for aid in sorted(_GENERIC_SMART_IDS & amap.keys()):
            a = amap[aid]
            thr = thresholds[aid]
            if 0 < a["value"] < thr:
                reasons.append({"kind": "attr_below_threshold", "id": aid,
                                "name": a["name"], "value": a["value"],
                                "threshold": thr})
                bad = True
    if is_ssd:
        for aid in sorted(_SSD_LIFE_IDS & amap.keys()):
            a = amap[aid]
            if a["value"] == 0:
                reasons.append({"kind": "life_zero", "id": aid, "name": a["name"]})
                bad = True
            elif 0 < a["value"] <= 10:
                reasons.append({"kind": "life_low", "id": aid, "name": a["name"],
                                "life": a["value"]})
                caution = True
    else:
        for aid in _SECTOR_IDS:
            a = amap.get(aid)
            count = a["raw"] & 0xFFFF if a else 0
            if count and count >= thresholds.get(aid, 1):
                reasons.append({"kind": "sectors", "id": aid, "name": a["name"],
                                "count": count})
                caution = True
    if bad:
        status = "bad"
    elif caution:
        status = "caution"
    elif trusted or is_ssd:
        status = "good"
    else:
        status = "unknown"
        reasons.append({"kind": "thresholds_missing"})
    return status, reasons


def _judge_nvme(nv) -> tuple[str, list]:
    """CDI's NVMe rules: critical warning or spare below the threshold is
    bad, spare exactly at the threshold is caution, life (100 - percentage
    used) at or under 10 is caution. Media errors stay display-only."""
    reasons = []
    bad = caution = False
    if nv["critical_warning"]:
        reasons.append({"kind": "critical_warning", "value": nv["critical_warning"]})
        bad = True
    spare, sthr = nv["available_spare_pct"], nv["available_spare_threshold"]
    if spare < sthr:
        reasons.append({"kind": "spare_below_threshold", "value": spare,
                        "threshold": sthr})
        bad = True
    elif spare == sthr and 0 < sthr <= 100:
        reasons.append({"kind": "spare_at_threshold", "value": spare,
                        "threshold": sthr})
        caution = True
    pct = nv["percentage_used"]
    life = 100 - pct
    if 0 <= pct <= 100 and life <= 10:
        reasons.append({"kind": "life_low", "life": life})
        caution = True
    status = "bad" if bad else ("caution" if caution else "good")
    return status, reasons


def health(index: int) -> dict:
    """Neutral shapes for every dead end: restricted (needs elevation),
    unsupported (no SMART/NVMe page on this bus), or a real health payload."""
    def _meta(desc: dict) -> dict:
        return {"bus": desc.get("bus", ""),
                "model": f"{desc.get('vendor', '')} {desc.get('product', '')}".strip() or desc.get("model", "")}

    try:
        # CDI opens the drive with GENERIC_READ | GENERIC_WRITE: the protocol
        # specific property queries require the write bit on current builds
        h = _open_drive(index, GENERIC_READ | 0x40000000)
    except MoslabError as e:
        if e.code == "access_denied":
            return {"restricted": True, **_meta({})}
        raise
    try:
        # the descriptor ioctl can fail per drive/bus even on a readable
        # handle (USB enclosures are known); degrade to a blank descriptor
        # and let the probe order decide, instead of surfacing a 500
        try:
            desc = _descriptor(h)
        except OSError:
            desc = {}
            try:
                it = _wmi_disk_rows().get(index)
                if it:
                    desc = {"model": _wmi_field(it, "Model"), "bus": ""}
            except Exception:   # noqa: BLE001 — WMI being absent is fine here
                pass
        bus = desc.get("bus_code")
        # NVMe owns its log page; everything else tries SMART first (the SAT
        # channel covers USB bridges) and falls back to NVMe when the bus
        # detection was wrong or the sector path is dead
        order = [_nvme_health] if bus == 17 else [_smart_health, _nvme_health]
        last = None
        for fn in order:
            try:
                r = fn(h)
                r.update(_meta(desc))
                if not r.get("model") and (r.get("identify") or {}).get("model"):
                    r["model"] = r["identify"]["model"]
                return r
            except (OSError, MoslabError) as e:
                last = e
        return {"unsupported": True, "detail": str(last), **_meta(desc)}
    finally:
        kernel32.CloseHandle(h)


# ------------------------------------------------------------- write semantics

def write_semantics(chunks: int = 64, chunk_kb: int = 64) -> dict:
    if not MIN_CHUNKS <= chunks <= MAX_CHUNKS:
        raise MoslabError("bad_param", f"chunks must be {MIN_CHUNKS}-{MAX_CHUNKS}")
    if chunk_kb not in CHUNK_KB_CHOICES:
        raise MoslabError("bad_param", "chunk_kb must be one of 4/16/64/256/1024")
    size = chunk_kb * 1024
    sector = 4096
    if size % sector:
        raise MoslabError("bad_param", "chunk size must be sector aligned")
    total = chunks * size

    scratch = Path(tempfile.gettempdir())
    target = scratch / "moslab_dk_target.bin"
    temp = scratch / "moslab_dk_temp.bin"
    hz = _qpc_hz()

    def _fill() -> bytes:
        return bytes(range(256)) * (size // 256)

    def _write_run(path: Path, flags: int, aligned: bool) -> tuple[float, float]:
        payload = _fill()
        buf = None
        addr = None
        src = None
        if aligned:
            addr = kernel32.VirtualAlloc(None, size, 0x3000, 0x04)  # MEM_COMMIT|RESERVE, PAGE_READWRITE
            if not addr:
                raise MoslabError("alloc_failed", "VirtualAlloc failed for the aligned buffer")
            ctypes.memmove(addr, payload, size)
            src = ctypes.c_void_p(addr)
        else:
            buf = ctypes.create_string_buffer(payload, size)
            src = ctypes.cast(buf, ctypes.c_void_p)
        t0 = _qpc()
        h = kernel32.CreateFileW(str(path), GENERIC_READ | 0x40000000, 0, None, 2,  # CREATE_ALWAYS
                                 FILE_ATTRIBUTE_NORMAL | flags, None)
        if h in (None, INVALID_HANDLE_VALUE):
            raise MoslabError("open_failed", "Failed to open the scratch file",
                              {"win32": ctypes.get_last_error()})
        try:
            if aligned:
                # the file must start (and grow) on sector boundaries
                kernel32.SetFilePointer(h, 0, None, 0)
            written = wintypes.DWORD(0)
            for _ in range(chunks):
                if not kernel32.WriteFile(h, src, size, ctypes.byref(written), None) or written.value != size:
                    raise MoslabError("write_failed", "WriteFile failed",
                                      {"win32": ctypes.get_last_error()})
        finally:
            kernel32.CloseHandle(h)
        t1 = _qpc()
        return _ms(t0, t1), 0.0, addr

    results = []

    # 1) buffered
    write_ms, _, _ = _write_run(target, 0, aligned=False)
    results.append({"mode": "buffered", "write_ms": write_ms, "finalize_ms": 0.0})

    # 2) write-through
    write_ms, _, _ = _write_run(target, FILE_FLAG_WRITE_THROUGH, aligned=False)
    results.append({"mode": "write_through", "write_ms": write_ms, "finalize_ms": 0.0})

    # 3) no buffering
    write_ms, _, addr = _write_run(target, FILE_FLAG_NO_BUFFERING, aligned=True)
    if addr:
        kernel32.VirtualFree(addr, 0, 0x8000)
    results.append({"mode": "no_buffering", "write_ms": write_ms, "finalize_ms": 0.0})

    # 4) atomic replace: buffered temp write + flush + MoveFileExW
    write_ms, _, _ = _write_run(temp, 0, aligned=False)
    t0 = _qpc()
    h = kernel32.CreateFileW(str(temp), GENERIC_READ | 0x40000000, 0, None, 3,  # OPEN_EXISTING
                             FILE_ATTRIBUTE_NORMAL, None)
    if h not in (None, INVALID_HANDLE_VALUE):
        kernel32.FlushFileBuffers(h)
        kernel32.CloseHandle(h)
        kernel32.MoveFileExW(str(temp), str(target), MOVEFILE_REPLACE_EXISTING)
    t1 = _qpc()
    results.append({"mode": "atomic", "write_ms": write_ms,
                    "finalize_ms": _ms(t0, t1)})

    for r in results:
        r["total_ms"] = round(r["write_ms"] + r["finalize_ms"], 3)
        r["mib_s"] = round(total / 1048576 / (r["total_ms"] / 1000.0), 1) if r["total_ms"] > 0 else None
        r["bytes"] = total
    return {"modes": results, "chunks": chunks, "chunk_kb": chunk_kb,
            "bytes": total, "target": str(target.resolve()), "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}


# ------------------------------------------------------- write bench (CDM semantics)
#
# Write benchmark ported from CrystalDiskMark's DiskBench (MIT License,
# Copyright (c) hiyohiyo, https://crystalmark.info/), which itself drives
# Microsoft diskspd: a pre-sized test file (SetEndOfFile prevents
# fragmentation, FSCTL_SET_COMPRESSION NONE) is hammered with unbuffered
# write-through OVERLAPPED writes at a given block size / queue depth /
# thread count, timed by duration, warmed up once and scored best-of-N with
# the average per-IO latency.

class _OVERLAPPED(ctypes.Structure):
    # the Pointer field overlays the Offset pair as a union; unused here, and
    # keeping it would push hEvent past the real kernel layout
    _fields_ = [
        ("Internal", ctypes.c_void_p),
        ("InternalHigh", ctypes.c_void_p),
        ("Offset", wintypes.DWORD),
        ("OffsetHigh", wintypes.DWORD),
        ("hEvent", wintypes.HANDLE),
    ]


WB_BLOCK_KB = (4, 64, 512, 1024)
WB_MIN_SIZE_MIB = 64
WB_MAX_SIZE_MIB = 4096
WB_MAX_QUEUE = 32
WB_MAX_THREADS = 8
WB_MAX_DURATION = 30
WB_MAX_RUNS = 3
_WB_CANCEL_AFTER_S = 30      # hard abort for stalled writes past the window
_WB_BUF_MIB = 1


def _wb_prepare(path: Path, size_mib: int, pattern: str) -> int:
    """Pre-size the test file and fill it with the data pattern (CDM Init)."""
    size = size_mib * 1048576
    h = kernel32.CreateFileW(str(path), GENERIC_READ | 0x40000000, 0, None, 2,
                             FILE_ATTRIBUTE_NORMAL | FILE_FLAG_NO_BUFFERING |
                             FILE_FLAG_SEQUENTIAL_SCAN, None)
    if h in (None, INVALID_HANDLE_VALUE):
        raise MoslabError("open_failed", "Failed to create the bench file",
                          {"win32": ctypes.get_last_error()})
    try:
        # SetEndOfFile up front: a contiguous-enough file fragments less
        end = ctypes.c_longlong(size)
        kernel32.SetFilePointerEx(h, end, None, 0)
        if not kernel32.SetEndOfFile(h):
            raise MoslabError("open_failed", "Failed to pre-size the bench file",
                              {"win32": ctypes.get_last_error()})
        kernel32.SetFilePointerEx(h, ctypes.c_longlong(0), None, 0)
        # compression off, so sparse/compact volumes cannot flatter the score
        fmt = ctypes.create_string_buffer(COMPRESSION_FORMAT_NONE.to_bytes(2, "little"), 2)
        kernel32.DeviceIoControl(h, FSCTL_SET_COMPRESSION, fmt, 2, None, 0, None, None)
        buf_size = _WB_BUF_MIB * 1048576
        addr = kernel32.VirtualAlloc(None, buf_size, 0x3000, 0x04)
        if not addr:
            raise MoslabError("alloc_failed", "VirtualAlloc failed for the bench buffer")
        src = ctypes.c_void_p(addr)
        if pattern == "zero":
            ctypes.memset(src, 0, buf_size)
        else:
            import random as _random
            payload = _random.randbytes(buf_size)
            ctypes.memmove(src, payload, buf_size)
        written = wintypes.DWORD(0)
        for _ in range(size_mib):
            if not kernel32.WriteFile(h, src, buf_size, ctypes.byref(written), None) \
                    or written.value != buf_size:
                raise MoslabError("write_failed", "Failed to fill the bench file",
                                  {"win32": ctypes.get_last_error()})
        kernel32.VirtualFree(src, 0, 0x8000)
    finally:
        kernel32.CloseHandle(h)
    return size


def _wb_worker(h, block: int, queue: int, base: int, span: int,
               random_mode: bool, lba_count: int, stop_qpc: int,
               buf: ctypes.c_void_p, out: list) -> None:
    """One thread: keep `queue` OVERLAPPED writes in flight until stop_qpc.
    Only IOs submitted before the deadline are counted; stragglers are
    cancelled after a grace period."""
    import random as _random
    rng = _random.Random(_random.random())
    events = (wintypes.HANDLE * queue)()
    ovls = []
    for i in range(queue):
        ev = kernel32.CreateEventW(None, False, False, None)   # auto-reset
        events[i] = ev
        ov = _OVERLAPPED()
        ov.hEvent = ev
        ovls.append(ov)
    submit_qpc = [0] * queue
    free = list(range(queue))
    inflight = 0
    counted = 0
    lat_sum = 0
    lat_n = 0
    pos = base
    span_end = base + span
    hard_end = stop_qpc + int(_WB_CANCEL_AFTER_S * _qpc_hz())
    try:
        while True:
            now = _qpc()
            while free and now < stop_qpc:
                slot = free.pop()
                if random_mode:
                    off = rng.randrange(lba_count) * block
                else:
                    off = pos
                    pos += block
                    if pos >= span_end:
                        pos = base            # wrap within this thread's region
                ovls[slot].Offset = off & 0xFFFFFFFF
                ovls[slot].OffsetHigh = (off >> 32) & 0xFFFFFFFF
                submit_qpc[slot] = _qpc()
                if not kernel32.WriteFile(h, buf, block, None, ctypes.byref(ovls[slot])):
                    err = ctypes.get_last_error()
                    if err != ERROR_IO_PENDING:
                        raise OSError(err)
                inflight += 1
                now = _qpc()
            if inflight == 0:
                if now >= stop_qpc:
                    break
                continue                   # window not open yet: spin briefly
            timeout_ms = max(1, min(1000, int((hard_end - now) * 1000 / _qpc_hz())))
            rc = kernel32.WaitForMultipleObjects(queue, events, False, timeout_ms)
            if rc == WAIT_TIMEOUT:
                if _qpc() > hard_end:
                    kernel32.CancelIoEx(h, None)   # stuck IOs: abort uncounted
                    break
                continue
            if not WAIT_OBJECT_0 <= rc < queue:
                break
            slot = rc
            inflight -= 1
            done = _qpc()
            if submit_qpc[slot] < stop_qpc:    # submitted inside the window
                counted += block
                lat_sum += done - submit_qpc[slot]
                lat_n += 1
            free.append(slot)
    except Exception as e:                     # noqa: BLE001 — surfaced to the caller
        out.append({"error": repr(e), "bytes": counted,
                    "lat_sum": lat_sum, "lat_n": lat_n})
        return
    finally:
        for ev in events:
            kernel32.CloseHandle(ev)
    out.append({"bytes": counted, "lat_sum": lat_sum, "lat_n": lat_n})


def _wb_run(path: Path, size: int, block: int, queue: int, threads: int,
            random_mode: bool, stop_qpc: int, pattern: str) -> tuple[int, float]:
    region = size // threads
    lba_count = size // block
    buf_size = _WB_BUF_MIB * 1048576
    addr = kernel32.VirtualAlloc(None, buf_size, 0x3000, 0x04)
    if not addr:
        raise MoslabError("alloc_failed", "VirtualAlloc failed for the bench buffer")
    buf = ctypes.c_void_p(addr)
    if pattern == "zero":
        ctypes.memset(buf, 0, buf_size)
    else:
        ctypes.memmove(buf, _rand_payload(buf_size), buf_size)
    results = []
    workers = []
    try:
        for tid in range(threads):
            h = kernel32.CreateFileW(str(path), GENERIC_READ | 0x40000000,
                                     FILE_SHARE_READ | FILE_SHARE_WRITE, None, 3,
                                     FILE_ATTRIBUTE_NORMAL | FILE_FLAG_NO_BUFFERING |
                                     FILE_FLAG_WRITE_THROUGH | FILE_FLAG_OVERLAPPED,
                                     None)
            if h in (None, INVALID_HANDLE_VALUE):
                raise MoslabError("open_failed", "Failed to open the bench file",
                                  {"win32": ctypes.get_last_error()})
            t = threading.Thread(target=_wb_worker, args=(
                h, block, queue, tid * region, region, random_mode,
                lba_count, stop_qpc, buf, results), daemon=True)
            t.start()
            workers.append((t, h))
        for t, _ in workers:
            t.join()
        errors = [r.pop("error") for r in results if "error" in r]
        if errors:
            raise MoslabError("write_failed", "The bench worker failed",
                              {"worker": errors[0]})
    finally:
        for _, h in workers:
            kernel32.CloseHandle(h)
        kernel32.VirtualFree(buf, 0, 0x8000)
    total = sum(r["bytes"] for r in results)
    lat_sum = sum(r["lat_sum"] for r in results)
    lat_n = sum(r["lat_n"] for r in results)
    lat_us = round(lat_sum * 1e6 / _qpc_hz() / lat_n, 1) if lat_n else None
    return total, lat_us


def _rand_payload(size: int) -> bytes:
    import random as _random
    return _random.randbytes(size)


def write_bench(block_kb: int = 1024, queue: int = 8, threads: int = 1,
                random: bool = False, pattern: str = "random",
                duration: int = 5, runs: int = 1, size_mib: int = 1024) -> dict:
    """CDM-style write benchmark over one pre-sized scratch file."""
    if block_kb not in WB_BLOCK_KB:
        raise MoslabError("bad_param", f"block_kb must be one of {WB_BLOCK_KB}")
    if not 1 <= queue <= WB_MAX_QUEUE:
        raise MoslabError("bad_param", f"queue must be 1-{WB_MAX_QUEUE}")
    if not 1 <= threads <= WB_MAX_THREADS:
        raise MoslabError("bad_param", f"threads must be 1-{WB_MAX_THREADS}")
    if not 1 <= duration <= WB_MAX_DURATION:
        raise MoslabError("bad_param", f"duration must be 1-{WB_MAX_DURATION}")
    if not 1 <= runs <= WB_MAX_RUNS:
        raise MoslabError("bad_param", f"runs must be 1-{WB_MAX_RUNS}")
    if not WB_MIN_SIZE_MIB <= size_mib <= WB_MAX_SIZE_MIB:
        raise MoslabError("bad_param",
                          f"size_mib must be {WB_MIN_SIZE_MIB}-{WB_MAX_SIZE_MIB}")
    if pattern not in ("random", "zero"):
        raise MoslabError("bad_param", "pattern must be random or zero")
    if size_mib % _WB_BUF_MIB:
        raise MoslabError("bad_param", "size_mib must be a multiple of 1")

    scratch = Path(tempfile.gettempdir())
    free = ctypes.c_ulonglong(0)
    total_bytes = ctypes.c_ulonglong(0)
    total_free = ctypes.c_ulonglong(0)
    kernel32.GetDiskFreeSpaceExW(str(scratch), ctypes.byref(free),
                                 ctypes.byref(total_bytes), ctypes.byref(total_free))
    if free.value < (size_mib + _WB_BUF_MIB) * 1048576:
        raise MoslabError("no_space", "Not enough free space for the bench file")
    target = scratch / "moslab_wb_target.tmp"
    block = block_kb * 1024
    try:
        size = _wb_prepare(target, size_mib, pattern)
        best_mib = None
        best_bytes = 0
        best_lat = None
        for j in range(runs + 1):          # run 0 is the warmup, discarded
            bytes_done, lat_us = _wb_run(target, size, block, queue, threads,
                                         random, _qpc() + duration * _qpc_hz(),
                                         pattern)
            if j == 0:
                continue
            mib_s = round(bytes_done / 1048576 / duration, 1)
            if best_mib is None or mib_s > best_mib:
                best_mib, best_bytes = mib_s, bytes_done
            if lat_us is not None and (best_lat is None or lat_us < best_lat):
                best_lat = lat_us
    finally:
        try:
            target.unlink()
        except OSError:
            pass
    return {"block_kb": block_kb, "queue": queue, "threads": threads,
            "random": random, "pattern": pattern, "duration_s": duration,
            "runs": runs, "size_mib": size_mib, "best_mib_s": best_mib,
            "min_latency_us": best_lat, "bytes": best_bytes,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
