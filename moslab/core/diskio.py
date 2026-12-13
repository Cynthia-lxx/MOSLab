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
- ATA/SATA: the legacy SMART_RCV_DRIVE_DATA with SMART READ ATTRIBUTES
  (0xB0/0x4F/0xC2, features 0xDA) -> the 512-byte attribute sector parsed into
  30 (id, flags, value, worst, raw) rows.
- Neither applies (USB bridges etc.) -> unsupported reply. Feasibility was
  verified live; every failure path degrades to a neutral shape.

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
IOCTL_STORAGE_QUERY_PROPERTY = _ctl(0x0000002D, 0x0000)
SMART_RCV_DRIVE_DATA = _ctl(0x00000007, 0x220C, 0, 1)

STORAGE_PROTOCOL_TYPE_NVME = 2
STORAGE_PROTOCOL_NVME_LOG_PAGE = 1
NVME_LOG_PAGE_HEALTH_INFO = 2
StorageDeviceProperty = 0
StorageDeviceProtocolSpecificProperty = 48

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


def _open_drive(index: int, access: int = 0):
    path = rf"\\.\PHYSICALDRIVE{index}"
    h = kernel32.CreateFileW(path, access,
                             FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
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
        raise OSError(ctypes.get_last_error())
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
    q = _STORAGE_PROPERTY_QUERY()
    q.PropertyId = StorageDeviceProperty
    q.QueryType = 0
    out, _ = _ioctl(h, IOCTL_STORAGE_QUERY_PROPERTY, q, 2048)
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


def drives(force: bool = False) -> dict:
    global _DRV_CACHE
    with _DRV_LOCK:
        if _DRV_CACHE is not None and not force:
            return _DRV_CACHE
        wmi_rows = {}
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
                    hr = _open_drive(idx, GENERIC_READ)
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
                items.append(info)
            finally:
                kernel32.CloseHandle(h)
        _DRV_CACHE = {"items": items, "count": len(items),
                      "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
        return _DRV_CACHE


# ------------------------------------------------------------- health

def _nvme_health(h) -> dict:
    q = _STORAGE_PROPERTY_QUERY()
    q.PropertyId = StorageDeviceProtocolSpecificProperty
    q.QueryType = 0
    pq = q.AdditionalParameters
    def _set_u32(off: int, val: int) -> None:
        pq[off:off + 4] = int(val).to_bytes(4, "little")
    _set_u32(0, STORAGE_PROTOCOL_TYPE_NVME)     # ProtocolType
    _set_u32(4, STORAGE_PROTOCOL_NVME_LOG_PAGE) # DataType
    _set_u32(8, NVME_LOG_PAGE_HEALTH_INFO)      # ProtocolDataRequestValue
    _set_u32(12, 28)                            # ProtocolDataRequestOffset
    _set_u32(16, 512)                           # ProtocolDataLength
    out, _ = _ioctl(h, IOCTL_STORAGE_QUERY_PROPERTY, q, 8 + 28 + 512 + 64)
    base = 8 + 28   # STORAGE_PROPERTY_QUERY header + STORAGE_PROTOCOL_QUERY
    raw = out.raw[base:base + 512]
    def u(off: int, n: int = 1) -> int:
        return int.from_bytes(raw[off:off + n], "little")
    temp_k = u(1, 2)
    return {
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


def _smart_attrs(h) -> dict:
    cin = _SENDCMDINPARAMS()
    cin.cBufferSize = 512
    cin.bFeaturesReg = 0xDA        # SMART READ ATTRIBUTES
    cin.bSectorCountReg = 1
    cin.bSectorNumberReg = 1
    cin.bCylLowReg = 0x4F
    cin.bCylHighReg = 0xC2
    cin.bDriveHeadReg = 0xA0
    cin.bCommandReg = 0xB0         # SMART
    cin.bDriveNumber = 0
    out, _ = _ioctl(h, SMART_RCV_DRIVE_DATA, cin, ctypes.sizeof(_SENDCMDOUTPARAMS) + 16)
    if out.raw[4] != 0:            # DriverStatus.bDriverError
        raise MoslabError("smart_failed", "The drive rejected the SMART query",
                          {"win32": int.from_bytes(out.raw[4:5], "little")})
    sector = out.raw[16:16 + 512]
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
    return {"kind": "smart", "attrs": attrs}


def health(index: int) -> dict:
    """Neutral shapes for every dead end: restricted (needs elevation),
    unsupported (no SMART/NVMe page on this bus), or a real health payload."""
    def _meta(desc: dict) -> dict:
        return {"bus": desc.get("bus", ""),
                "model": f"{desc.get('vendor', '')} {desc.get('product', '')}".strip() or desc.get("model", "")}

    try:
        h = _open_drive(index, GENERIC_READ)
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
        order = [_nvme_health] if bus == 17 else ([_smart_attrs] if bus in (2, 3, 10) else [_nvme_health, _smart_attrs])
        last = None
        for fn in order:
            try:
                r = fn(h)
                r.update(_meta(desc))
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
