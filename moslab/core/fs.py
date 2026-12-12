# -*- coding: utf-8 -*-
"""Core for fileattr (MOS 4.1 files + 4.3 structure dissection, live).

- file_meta(path): the aggregate metadata card. GetFileAttributesExW plus a
  FILE_FLAG_BACKUP_SEMANTICS handle for GetFileInformationByHandle (volume
  serial, file index, link count, UTC times), GetFileType classification and
  GetFinalPathNameByHandleW canonical path; attribute bits decoded to named
  flags. A file opened exclusively still yields the card (handle error kept).
- streams(path): FindFirstStreamW enumeration (NTFS named streams / ADS).
- hardlinks(path): FindFirstFileNameW enumeration of every link path.
- reparse_info(path): FSCTL_GET_REPARSE_POINT, tag + substitute/print names.
- mft_record(path): admin-gated structure dissection. FSCTL_GET_NTFS_FILE_RECORD
  on the volume device returns the file's real MFT record; parsed into the
  FILE header (update-sequence fixup applied and verified) and the attribute
  chain ($STANDARD_INFORMATION / $FILE_NAME / $DATA, resident value or
  non-resident run list). Non-admin callers get a restricted marker.
- Experiment primitives for the lab section: one held handle with a chosen
  share mode (hold/probe/release), LockFileEx region lock/unlock with
  read-conflict probes, and seek-write / set-end / read-back byte operations.
- Directory tree / path lab (MOS 4.2 + 4.3.4, live): one-level list_dir with
  badge inputs (reparse tag from the find data, link count via one
  attribute-only handle per entry, single-level cap, Explorer-style
  localized folder names read from desktop.ini), per-component
  resolve_path with GetFullPathNameW / GetFinalPathNameByHandle contrast,
  mkdir / rmdir / rename wrappers, the three sharing forms
  (CreateHardLinkW / CreateSymbolicLinkW / mount-point junction), a
  Recycle-Bin delete companion (SHFileOperationW + FOF_ALLOWUNDO) and
  reparse tag classification (name-surrogate bit / cloud family).
"""
from __future__ import annotations

import ctypes
import os
import struct
import threading
from ctypes import wintypes
from datetime import datetime, timedelta, timezone

from moslab.core.errors import InvalidPathError, MoslabError, NotFoundError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)
shlwapi = ctypes.WinDLL("shlwapi", use_last_error=True)

# ---------------------------------------------------------------- constants

INVALID_HANDLE = ctypes.c_void_p(-1).value
OPEN_EXISTING = 3
OPEN_ALWAYS = 4
FILE_SHARE_READ = 0x1
FILE_SHARE_WRITE = 0x2
FILE_SHARE_DELETE = 0x4
FILE_READ_ATTRIBUTES = 0x0080
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_BEGIN = 0
INVALID_SET_FILE_POINTER = 0xFFFFFFFF

LOCKFILE_FAIL_IMMEDIATELY = 0x1
LOCKFILE_EXCLUSIVE_LOCK = 0x2

FSCTL_GET_REPARSE_POINT = 0x000900A8
FSCTL_GET_NTFS_FILE_RECORD = 0x00090068
FSCTL_SET_REPARSE_POINT = 0x000900E8   # function 58 << 2, mirrors GET (42 << 2 = 0x900A8)
IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003
IO_REPARSE_TAG_SYMLINK = 0xA000000C

# reparse tag classification (files-community FolderSearch.cs:668-673): the
# name-surrogate bit marks tags that substitute a name (mount point / symlink
# carry it, cloud filters do not); the 0x9000 high word marks the cloud family
REPARSE_NAME_SURROGATE_BIT = 0x20000000
REPARSE_CLOUD_FAMILY_MASK = 0xFFFF0000
REPARSE_CLOUD_FAMILY_VALUE = 0x90000000
# known reparse tags (Microsoft's published list, the ones a desktop system
# actually carries; unknown tags render as the bare hex tag)
REPARSE_TAG_NAMES = {
    0xA0000003: "Mount Point",
    0xA000000C: "Symbolic Link",
    0x80000005: "Dedup",
    0x80000006: "NFS Symlink",
    0x80000007: "File Placeholder",
    0x80000008: "WOF Overlay",
    0x8000000A: "CSV",
    0x8000001B: "App Exec Link",
    0x80000020: "Windows Container",
}

INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF
FILE_ATTRIBUTE_READONLY = 0x0001
FILE_ATTRIBUTE_HIDDEN = 0x0002
FILE_ATTRIBUTE_SYSTEM = 0x0004
SYMBOLIC_LINK_FLAG_FILE = 0
SYMBOLIC_LINK_FLAG_DIRECTORY = 0x1
SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE = 0x2

# recycle-bin delete via the shell (companion of the permanent delete below)
FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040
FOF_NOERRORUI = 0x0400
FOF_NO_UI = 0x0614   # SILENT | NOCONFIRMATION | NOERRORUI | NOCONFIRMMKDIR

ERROR_SHARING_VIOLATION = 32
ERROR_LOCK_VIOLATION = 33
ERROR_MORE_DATA = 234
ERROR_NOT_SAME_DEVICE = 17
ERROR_FILE_EXISTS = 80
ERROR_ALREADY_EXISTS = 183
ERROR_DIR_NOT_EMPTY = 145
ERROR_PRIVILEGE_NOT_HELD = 1314

# win32 code → machine-readable kind for the directory/link operations
_OP_ERRORS = {
    2: "not_found", 3: "not_found", 5: "access_denied",
    ERROR_NOT_SAME_DEVICE: "not_same_volume",
    ERROR_FILE_EXISTS: "already_exists", ERROR_ALREADY_EXISTS: "already_exists",
    ERROR_DIR_NOT_EMPTY: "dir_not_empty", ERROR_PRIVILEGE_NOT_HELD: "privilege",
    206: "name_too_long",
}

FILE_TYPE_NAMES = {1: "DISK", 2: "CHAR", 3: "PIPE", 4: "REMOTE"}

ATTR_FLAGS = [
    (0x0001, "readonly"), (0x0002, "hidden"), (0x0004, "system"),
    (0x0010, "directory"), (0x0020, "archive"), (0x0080, "normal"),
    (0x0100, "temporary"), (0x0200, "sparse_file"), (0x0400, "reparse_point"),
    (0x0800, "compressed"), (0x1000, "offline"), (0x2000, "not_content_indexed"),
    (0x4000, "encrypted"),
]

MFT_ATTR_NAMES = {
    0x10: "$STANDARD_INFORMATION", 0x20: "$ATTRIBUTE_LIST",
    0x30: "$FILE_NAME", 0x40: "$OBJECT_ID", 0x50: "$SECURITY_DESCRIPTOR",
    0x60: "$VOLUME_NAME", 0x70: "$VOLUME_INFORMATION", 0x80: "$DATA",
    0x90: "$INDEX_ROOT", 0xA0: "$INDEX_ALLOCATION", 0xB0: "$BITMAP",
    0x100: "$LOGGED_UTILITY_STREAM",
}

# share-mode presets for the conflict experiment
SHARE_MODES = {"none": 0, "r": FILE_SHARE_READ, "rw": FILE_SHARE_READ | FILE_SHARE_WRITE,
               "rwd": FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE}

# byte-view window caps (compute discipline)
READ_WINDOW_MAX = 512
WRITE_PAYLOAD_MAX = 4096

# ---------------------------------------------------------------- structures


class WIN32_FILE_ATTRIBUTE_DATA(ctypes.Structure):
    _fields_ = [
        ("dwFileAttributes", wintypes.DWORD),
        ("ftCreationTime", wintypes.FILETIME),
        ("ftLastAccessTime", wintypes.FILETIME),
        ("ftLastWriteTime", wintypes.FILETIME),
        ("nFileSizeHigh", wintypes.DWORD),
        ("nFileSizeLow", wintypes.DWORD),
    ]


class WIN32_FIND_STREAM_DATA(ctypes.Structure):
    _fields_ = [
        ("llStreamSize", ctypes.c_longlong),
        ("cStreamName", wintypes.WCHAR * 296),
    ]


class BY_HANDLE_FILE_INFORMATION(ctypes.Structure):
    """wintypes lacks this one too (same as OVERLAPPED above)."""
    _fields_ = [
        ("dwFileAttributes", wintypes.DWORD),
        ("ftCreationTime", wintypes.FILETIME),
        ("ftLastAccessTime", wintypes.FILETIME),
        ("ftLastWriteTime", wintypes.FILETIME),
        ("dwVolumeSerialNumber", wintypes.DWORD),
        ("nFileSizeHigh", wintypes.DWORD),
        ("nFileSizeLow", wintypes.DWORD),
        ("nNumberOfLinks", wintypes.DWORD),
        ("nFileIndexHigh", wintypes.DWORD),
        ("nFileIndexLow", wintypes.DWORD),
    ]


class NTFS_RECORD_INPUT_BUFFER(ctypes.Structure):
    _fields_ = [("FileRecordNumber", ctypes.c_longlong)]


class OVERLAPPED(ctypes.Structure):
    """wintypes lacks OVERLAPPED (same story as SECURITY_ATTRIBUTES); the
    Offset/OffsetHigh pair overlaps the 64-bit Pointer by SDK layout."""
    _fields_ = [
        ("Internal", ctypes.POINTER(ctypes.c_ulong)),
        ("InternalHigh", ctypes.POINTER(ctypes.c_ulong)),
        ("Offset", wintypes.DWORD),
        ("OffsetHigh", wintypes.DWORD),
        ("hEvent", wintypes.HANDLE),
    ]


class NTFS_FILE_RECORD_OUTPUT_BUFFER(ctypes.Structure):
    _fields_ = [
        ("FileRecordNumber", ctypes.c_longlong),
        ("FileRecordLength", wintypes.DWORD),
        ("FileRecordBuffer", ctypes.c_ubyte * 1),
    ]


class SHFILEOPSTRUCTW(ctypes.Structure):
    """wintypes does not carry it (same as OVERLAPPED above); pFrom/pTo are
    double-null-terminated multi-string pointers."""
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("wFunc", wintypes.UINT),
        ("pFrom", wintypes.LPCWSTR),
        ("pTo", wintypes.LPCWSTR),
        ("fFlags", ctypes.c_ushort),
        ("fAnyOperationsAborted", wintypes.BOOL),
        ("hNameMappings", wintypes.LPVOID),
        ("lpszProgressTitle", wintypes.LPCWSTR),
    ]


# explicit argtypes: 64-bit handle truncation without them (a lesson already
# paid for in the ConPTY/shell and vmpaging work)
kernel32.CreateFileW.argtypes = (
    wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
    wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
)
kernel32.CreateFileW.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.GetFileAttributesExW.argtypes = (
    wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(WIN32_FILE_ATTRIBUTE_DATA), wintypes.DWORD,
)
kernel32.GetFileAttributesExW.restype = wintypes.BOOL
kernel32.GetFileInformationByHandle.argtypes = (
    wintypes.HANDLE, ctypes.POINTER(BY_HANDLE_FILE_INFORMATION),
)
kernel32.GetFileInformationByHandle.restype = wintypes.BOOL
kernel32.GetFileType.argtypes = (wintypes.HANDLE,)
kernel32.GetFileType.restype = wintypes.DWORD
kernel32.GetFinalPathNameByHandleW.argtypes = (
    wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
)
kernel32.GetFinalPathNameByHandleW.restype = wintypes.DWORD
kernel32.FindFirstStreamW.argtypes = (
    wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(WIN32_FIND_STREAM_DATA), wintypes.DWORD,
)
kernel32.FindFirstStreamW.restype = wintypes.HANDLE
kernel32.FindNextStreamW.argtypes = (wintypes.HANDLE, ctypes.POINTER(WIN32_FIND_STREAM_DATA))
kernel32.FindNextStreamW.restype = wintypes.BOOL
kernel32.FindFirstFileNameW.argtypes = (
    wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPWSTR,
)
kernel32.FindFirstFileNameW.restype = wintypes.HANDLE
kernel32.FindNextFileNameW.argtypes = (
    wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD), wintypes.LPWSTR,
)
kernel32.FindNextFileNameW.restype = wintypes.BOOL
kernel32.DeviceIoControl.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
    wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
)
kernel32.DeviceIoControl.restype = wintypes.BOOL
kernel32.LockFileEx.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
    wintypes.DWORD, ctypes.POINTER(OVERLAPPED),
)
kernel32.LockFileEx.restype = wintypes.BOOL
kernel32.UnlockFileEx.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
    ctypes.POINTER(OVERLAPPED),
)
kernel32.UnlockFile.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
)
kernel32.UnlockFile.restype = wintypes.BOOL
kernel32.SetFilePointerEx.argtypes = (
    wintypes.HANDLE, ctypes.c_longlong, ctypes.POINTER(ctypes.c_longlong), wintypes.DWORD,
)
kernel32.SetFilePointerEx.restype = wintypes.BOOL
kernel32.ReadFile.argtypes = (
    wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
)
kernel32.ReadFile.restype = wintypes.BOOL
kernel32.WriteFile.argtypes = (
    wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
)
kernel32.WriteFile.restype = wintypes.BOOL
kernel32.SetEndOfFile.argtypes = (wintypes.HANDLE,)
kernel32.SetEndOfFile.restype = wintypes.BOOL
shell32.IsUserAnAdmin.argtypes = ()
shell32.IsUserAnAdmin.restype = wintypes.BOOL
shell32.SHFileOperationW.argtypes = (ctypes.POINTER(SHFILEOPSTRUCTW),)
shell32.SHFileOperationW.restype = ctypes.c_int
shlwapi.SHLoadIndirectString.argtypes = (
    wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, ctypes.POINTER(wintypes.LPVOID),
)
shlwapi.SHLoadIndirectString.restype = ctypes.HRESULT
kernel32.GetPrivateProfileStringW.argtypes = (
    wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR,
    wintypes.LPWSTR, wintypes.DWORD, wintypes.LPCWSTR,
)
kernel32.GetPrivateProfileStringW.restype = wintypes.DWORD
kernel32.FindFirstFileW.argtypes = (
    wintypes.LPCWSTR, ctypes.POINTER(wintypes.WIN32_FIND_DATAW),
)
kernel32.FindFirstFileW.restype = wintypes.HANDLE
kernel32.FindNextFileW.argtypes = (
    wintypes.HANDLE, ctypes.POINTER(wintypes.WIN32_FIND_DATAW),
)
kernel32.FindNextFileW.restype = wintypes.BOOL
kernel32.FindClose.argtypes = (wintypes.HANDLE,)
kernel32.FindClose.restype = wintypes.BOOL
kernel32.GetFileAttributesW.argtypes = (wintypes.LPCWSTR,)
kernel32.GetFileAttributesW.restype = wintypes.DWORD
kernel32.CreateDirectoryW.argtypes = (wintypes.LPCWSTR, wintypes.LPVOID)
kernel32.CreateDirectoryW.restype = wintypes.BOOL
kernel32.RemoveDirectoryW.argtypes = (wintypes.LPCWSTR,)
kernel32.RemoveDirectoryW.restype = wintypes.BOOL
kernel32.MoveFileExW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD)
kernel32.MoveFileExW.restype = wintypes.BOOL
kernel32.CreateHardLinkW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPVOID)
kernel32.CreateHardLinkW.restype = wintypes.BOOL
kernel32.CreateSymbolicLinkW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD)
kernel32.CreateSymbolicLinkW.restype = wintypes.BOOL
kernel32.GetFullPathNameW.argtypes = (
    wintypes.LPCWSTR, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.LPWSTR),
)
kernel32.GetFullPathNameW.restype = wintypes.DWORD

# ---------------------------------------------------------------- helpers


def _win_err() -> int:
    return ctypes.get_last_error()


def _ticks_to_iso(ticks: int) -> str | None:
    if ticks == 0:
        return None
    base = datetime(1601, 1, 1, tzinfo=timezone.utc)
    return (base + timedelta(microseconds=ticks // 10)).isoformat(timespec="milliseconds")


def _ft_to_iso(ft) -> str | None:
    """FILETIME (100 ns ticks since 1601-01-01 UTC) to ISO 8601."""
    return _ticks_to_iso((ft.dwHighDateTime << 32) | ft.dwLowDateTime)


def _norm(path: str) -> str:
    p = (path or "").strip()
    if not p:
        raise InvalidPathError("A file path is required")
    p = os.path.abspath(os.path.expandvars(p))
    return p


def _open_meta(path: str, flags: int = FILE_FLAG_BACKUP_SEMANTICS):
    """FILE_READ_ATTRIBUTES | BACKUP_SEMANTICS handle: works on directories and
    files even when data access would conflict; reparse queries add
    FILE_FLAG_OPEN_REPARSE_POINT so a link is not resolved to its target."""
    h = kernel32.CreateFileW(
        path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_EXISTING, flags, None,
    )
    if h == INVALID_HANDLE or h is None:
        return None, _win_err()
    return h, 0


def _win32_open_error(code: int) -> str:
    if code == 2:
        return "not_found"
    if code == 5:
        return "access_denied"
    if code == ERROR_SHARING_VIOLATION:
        return "sharing_violation"
    return "open_failed"


def _op_error(code: int) -> str:
    return _OP_ERRORS.get(code, "op_failed")


def _decode_attrs(raw: int) -> list[str]:
    return [name for bit, name in ATTR_FLAGS if raw & bit]


def is_admin() -> bool:
    return bool(shell32.IsUserAnAdmin())


# ---------------------------------------------------------------- metadata


def file_meta(path: str) -> dict:
    """Aggregate metadata card for one filesystem entry (millisecond-scale)."""
    p = _norm(path)
    if not os.path.exists(p):
        raise NotFoundError("The path does not exist", {"path": p})

    data = WIN32_FILE_ATTRIBUTE_DATA()
    if not kernel32.GetFileAttributesExW(p, 0, ctypes.byref(data), ctypes.sizeof(data)):
        raise MoslabError("query_failed", "GetFileAttributesExW failed", {"win32": _win_err()})

    size = (data.nFileSizeHigh << 32) | data.nFileSizeLow
    meta: dict = {
        "path": p,
        "attributes": {"raw": f"0x{data.dwFileAttributes:08X}", "flags": _decode_attrs(data.dwFileAttributes)},
        "size": size,
        "times": {
            "creation": _ft_to_iso(data.ftCreationTime),
            "last_access": _ft_to_iso(data.ftLastAccessTime),
            "last_write": _ft_to_iso(data.ftLastWriteTime),
        },
    }

    h, err = _open_meta(p)
    if h is None:
        # exclusively-held file: the attribute card stands alone (neutral note)
        meta["handle_error"] = {"win32": err, "kind": _win32_open_error(err)}
        return meta
    try:
        info = BY_HANDLE_FILE_INFORMATION()
        if kernel32.GetFileInformationByHandle(h, ctypes.byref(info)):
            meta["volume_serial"] = f"0x{info.dwVolumeSerialNumber:08X}"
            meta["link_count"] = info.nNumberOfLinks
            idx = (info.nFileIndexHigh << 32) | info.nFileIndexLow
            meta["file_index"] = idx
            meta["times"] = {
                "creation": _ft_to_iso(info.ftCreationTime) or meta["times"]["creation"],
                "last_access": _ft_to_iso(info.ftLastAccessTime) or meta["times"]["last_access"],
                "last_write": _ft_to_iso(info.ftLastWriteTime) or meta["times"]["last_write"],
            }
        ftype = kernel32.GetFileType(h)
        meta["type"] = {"code": ftype, "name": FILE_TYPE_NAMES.get(ftype, "UNKNOWN")}
        n = kernel32.GetFinalPathNameByHandleW(h, None, 0, 0)
        if n:
            buf = ctypes.create_unicode_buffer(n)
            if kernel32.GetFinalPathNameByHandleW(h, buf, n, 0):
                meta["final_path"] = buf.value.replace("\\\\?\\", "")
    finally:
        kernel32.CloseHandle(h)

    if meta["attributes"]["flags"] and "reparse_point" in meta["attributes"]["flags"]:
        meta["reparse"] = reparse_info(p)
    return meta


# ---------------------------------------------------------------- streams


def streams(path: str) -> list[dict]:
    """Enumerate NTFS named streams (::$DATA plus ADS). Fails on non-NTFS volumes."""
    p = _norm(path)
    out: list[dict] = []
    fsd = WIN32_FIND_STREAM_DATA()
    h = kernel32.FindFirstStreamW(p, 0, ctypes.byref(fsd), 0)
    if h == INVALID_HANDLE or h is None:
        raise MoslabError("not_supported", "Named streams are not available here", {"win32": _win_err()})
    try:
        while True:
            out.append({"name": fsd.cStreamName, "size": fsd.llStreamSize})
            if not kernel32.FindNextStreamW(h, ctypes.byref(fsd)):
                break
    finally:
        kernel32.CloseHandle(h)
    return out


# ---------------------------------------------------------------- hard links


def hardlinks(path: str) -> dict:
    """All paths that resolve to the same file (FindFirstFileNameW). Each call
    needs the buffer; on ERROR_MORE_DATA the required size comes back in the
    length parameter."""
    p = _norm(path)
    paths: list[str] = []
    size = 32768
    buf = ctypes.create_unicode_buffer(size)
    needed = wintypes.DWORD(size)
    h = kernel32.FindFirstFileNameW(p, 0, ctypes.byref(needed), buf)
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        if code == ERROR_MORE_DATA:
            size = needed.value
            buf = ctypes.create_unicode_buffer(size)
            needed = wintypes.DWORD(size)
            h = kernel32.FindFirstFileNameW(p, 0, ctypes.byref(needed), buf)
        if h == INVALID_HANDLE or h is None:
            code = _win_err()
            if code == 2:
                raise NotFoundError("The path does not exist", {"path": p})
            raise MoslabError("links_unavailable", "Link enumeration is not available here", {"win32": code})
    try:
        paths.append(buf.value)
        while True:
            needed = wintypes.DWORD(size)
            if not kernel32.FindNextFileNameW(h, ctypes.byref(needed), buf):
                code = _win_err()
                if code == ERROR_MORE_DATA and needed.value:
                    size = needed.value
                    buf = ctypes.create_unicode_buffer(size)
                    needed = wintypes.DWORD(size)
                    if not kernel32.FindNextFileNameW(h, ctypes.byref(needed), buf):
                        break
                else:
                    break
            paths.append(buf.value)
    finally:
        kernel32.CloseHandle(h)
    return {"count": len(paths), "paths": paths}


# ---------------------------------------------------------------- reparse points


def reparse_info(path: str) -> dict:
    """Reparse tag + substitute/print names (mount point / symlink). The handle
    opens with FILE_FLAG_OPEN_REPARSE_POINT, otherwise the link would resolve
    to its target. Non-reparse paths answer {"is_reparse": false} instead of an
    error (the caller probes unconditionally)."""
    p = _norm(path)
    data = WIN32_FILE_ATTRIBUTE_DATA()
    if not kernel32.GetFileAttributesExW(p, 0, ctypes.byref(data), ctypes.sizeof(data)):
        raise MoslabError("query_failed", "GetFileAttributesExW failed", {"win32": _win_err()})
    if not data.dwFileAttributes & 0x0400:
        return {"is_reparse": False}
    h, err = _open_meta(p, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
    if h is None:
        raise MoslabError("open_failed", "The target cannot be opened", {"win32": err})
    try:
        out = ctypes.create_string_buffer(16 * 1024)
        ret = wintypes.DWORD(0)
        ok = kernel32.DeviceIoControl(
            h, FSCTL_GET_REPARSE_POINT, None, 0, out, ctypes.sizeof(out), ctypes.byref(ret), None,
        )
        if not ok:
            code = _win_err()
            if code == 4390:   # ERROR_NOT_A_REPARSE_POINT
                return {"is_reparse": False}
            raise MoslabError("query_failed", "FSCTL_GET_REPARSE_POINT failed", {"win32": code})
        raw = out.raw[: ret.value]
        tag = int.from_bytes(raw[0:4], "little")
        # name offsets are relative to the PathBuffer start: byte 16 for a
        # mount point, byte 20 for a symlink (Flags sits before PathBuffer)
        info: dict = {"is_reparse": True, "tag": f"0x{tag:08X}"}
        if tag == IO_REPARSE_TAG_MOUNT_POINT:
            info["kind"] = "mount_point"
            soff, slen = int.from_bytes(raw[8:10], "little"), int.from_bytes(raw[10:12], "little")
            poff, plen = int.from_bytes(raw[12:14], "little"), int.from_bytes(raw[14:16], "little")
            base = 16
        elif tag == IO_REPARSE_TAG_SYMLINK:
            info["kind"] = "symlink"
            soff, slen = int.from_bytes(raw[8:10], "little"), int.from_bytes(raw[10:12], "little")
            poff, plen = int.from_bytes(raw[12:14], "little"), int.from_bytes(raw[14:16], "little")
            info["relative"] = bool(int.from_bytes(raw[16:20], "little") & 1)
            base = 20
        else:
            info["kind"] = "other"
        # tag classification (files-community FolderSearch.cs:668-673): the
        # name-surrogate bit and the 0x9000 cloud-family high word
        tag_name = REPARSE_TAG_NAMES.get(tag)
        if tag_name:
            info["tag_name"] = tag_name
        info["surrogate"] = bool(tag & REPARSE_NAME_SURROGATE_BIT)
        if (tag & REPARSE_CLOUD_FAMILY_MASK) == REPARSE_CLOUD_FAMILY_VALUE:
            info["family"] = "cloud"
        elif tag & REPARSE_NAME_SURROGATE_BIT:
            info["family"] = "name_surrogate"
        else:
            info["family"] = "regular"
        if info["kind"] == "other":
            return info
        sub = raw[base + soff: base + soff + slen].decode("utf-16-le", "replace")
        prt = raw[base + poff: base + poff + plen].decode("utf-16-le", "replace")
        info["substitute"] = sub.replace("\\??\\", "")
        info["print"] = prt
        return info
    finally:
        kernel32.CloseHandle(h)


# ---------------------------------------------------------------- MFT record


def _apply_fixups(record: bytearray, usa_offset: int, usa_count: int) -> dict:
    """Apply the update-sequence array: verify each sector's trailing word and
    restore the original values it replaced on disk."""
    if usa_count < 1 or usa_offset + usa_count * 2 > len(record):
        return {"valid": False, "count": usa_count}
    check = int.from_bytes(record[usa_offset: usa_offset + 2], "little")
    sector_size = 512
    valid = True
    for i in range(1, usa_count):
        end = i * sector_size - 2
        if end + 2 > len(record) or end < 0:
            valid = False
            break
        if int.from_bytes(record[end: end + 2], "little") != check:
            valid = False
        stored = int.from_bytes(record[usa_offset + i * 2: usa_offset + i * 2 + 2], "little")
        record[end: end + 2] = stored.to_bytes(2, "little")
    return {"valid": valid, "count": usa_count, "offset": usa_offset}


def _parse_runs(buf: bytes, pos: int) -> list[dict]:
    """MFT data-run list: header nibbles (L=length bytes, O=offset bytes), LCN
    values are deltas from the previous extent."""
    runs: list[dict] = []
    acc = 0
    while pos < len(buf):
        head = buf[pos]
        pos += 1
        lb, ob = head & 0x0F, head >> 4
        if lb == 0:
            break
        length = int.from_bytes(buf[pos: pos + lb], "little")
        pos += lb
        if ob:
            delta = int.from_bytes(buf[pos: pos + ob], "little", signed=True)
            pos += ob
        else:
            delta = 0   # sparse hole
        acc += delta
        runs.append({"lcn_delta": delta, "lcn": acc, "clusters": length})
        if len(runs) >= 64:   # cap: the walk is illustrative, not a full map dump
            break
    return runs


def _decode_attribute(record: bytes, pos: int) -> dict | None:
    """One attribute header at pos; decoded payload for the dissection view."""
    if pos + 4 > len(record):
        return None
    atype = int.from_bytes(record[pos: pos + 4], "little")
    if atype == 0xFFFFFFFF or atype == 0:
        return {"type": "end", "name": "end"}
    length = int.from_bytes(record[pos + 4: pos + 8], "little")
    if length <= 0 or pos + length > len(record):
        return None
    non_resident = record[pos + 8]
    name_len = record[pos + 9]
    name_off = int.from_bytes(record[pos + 10: pos + 12], "little")
    flags = int.from_bytes(record[pos + 12: pos + 14], "little")
    flag_bits = [name for bit, name in ((1, "compressed"), (0x4000, "encrypted"), (0x8000, "sparse")) if flags & bit]
    attr: dict = {
        "type": f"0x{atype:X}", "name": MFT_ATTR_NAMES.get(atype, "unknown"),
        "resident": non_resident == 0, "length": length,
        "flags": ",".join(flag_bits),
    }
    if name_len:
        raw = record[pos + name_off: pos + name_off + name_len * 2]
        attr["stream_name"] = raw.decode("utf-16-le", "replace").rstrip("\x00")

    if non_resident == 0:
        vlen = int.from_bytes(record[pos + 16: pos + 20], "little")
        voff = int.from_bytes(record[pos + 20: pos + 22], "little")
        attr["value_size"] = vlen
        value = record[pos + voff: pos + voff + vlen]
        if atype == 0x10 and vlen >= 32:   # $STANDARD_INFORMATION: four FILETIMEs at value[0:32] (real records are 48+ bytes on Vista+)
            attr["times"] = {
                "created": _ticks_to_iso(int.from_bytes(value[0:8], "little")),
                "accessed": _ticks_to_iso(int.from_bytes(value[8:16], "little")),
                "mft_modified": _ticks_to_iso(int.from_bytes(value[16:24], "little")),
                "mft_accessed": _ticks_to_iso(int.from_bytes(value[24:32], "little")),
            }
        elif atype == 0x30 and vlen >= 66:   # $FILE_NAME: name fields sit at value[64..] (after flags + reparse)
            parent = int.from_bytes(value[0:8], "little") & 0xFFFFFFFFFFFF
            fn_real = int.from_bytes(value[48:56], "little")
            nl = value[64]
            ns = value[65]
            raw = value[66: 66 + nl * 2]
            attr["file_name"] = {"parent_ref": parent, "name": raw.decode("utf-16-le", "replace"),
                                 "namespace": ns, "real_size": fn_real}
        return attr

    # non-resident header: start VCN +16, last VCN +24, run list offset +32,
    # compression unit +34, 4 bytes padding, allocated size +40, real size +48
    # (initialized size +56; the sizes sit after the padding, NOT at +36/+44 —
    # reading there shifts both up by 4 bytes and multiplies them by 2^32)
    start_vcn = int.from_bytes(record[pos + 16: pos + 24], "little", signed=True)
    run_off = int.from_bytes(record[pos + 32: pos + 34], "little")
    alloc = int.from_bytes(record[pos + 40: pos + 48], "little")
    real = int.from_bytes(record[pos + 48: pos + 56], "little")
    attr.update({"start_vcn": start_vcn, "alloc_size": alloc, "real_size": real})
    if run_off and run_off < length:
        attr["runs"] = _parse_runs(record[pos: pos + length], run_off)
    return attr


def _parse_mft_record(raw: bytes, requested: int) -> dict:
    """Parse the FSCTL_GET_NTFS_FILE_RECORD output: 8-byte returned number,
    4-byte record length, then the record body (FileRecordBuffer sits at byte
    offset 12; locate the FILE magic defensively so padding variants survive)."""
    returned = int.from_bytes(raw[0:8], "little")
    reclen = int.from_bytes(raw[8:12], "little")
    sig = raw.find(b"FILE", 8, 8 + 64)
    if sig < 0:
        raise MoslabError("parse_error", "Unexpected MFT record signature",
                          {"head": raw[8:40].hex()})
    record = bytearray(raw[sig: sig + reclen])

    usa_offset = int.from_bytes(record[4:6], "little")
    usa_count = int.from_bytes(record[6:8], "little")
    fixup = _apply_fixups(record, usa_offset, usa_count)
    # FILE record header: attrs offset @0x14, bytes in use @0x18
    attrs_off = int.from_bytes(record[20:22], "little")
    in_use = int.from_bytes(record[24:28], "little")

    attrs: list[dict] = []
    pos = attrs_off
    while pos + 8 <= in_use and pos + 8 <= len(record):
        attr = _decode_attribute(bytes(record), pos)
        if attr is None or attr.get("type") == "end":
            break
        attrs.append(attr)
        nxt = int.from_bytes(record[pos + 4: pos + 8], "little")
        if nxt <= 0:
            break
        pos += nxt

    return {
        "available": True,
        "requested": requested,
        "returned": returned,
        "matched": returned == requested,
        "record_bytes": reclen,
        "bytes_in_use": in_use,
        "fixup": fixup,
        "attributes": attrs,
    }


def mft_record(path: str) -> dict:
    """Real MFT record dissection for one file (admin-gated: volume handle)."""
    p = _norm(path)
    if not os.path.exists(p):
        raise NotFoundError("The path does not exist", {"path": p})

    h, err = _open_meta(p)
    if h is None:
        raise MoslabError("open_failed", "The target cannot be opened", {"win32": err})
    try:
        info = BY_HANDLE_FILE_INFORMATION()
        if not kernel32.GetFileInformationByHandle(h, ctypes.byref(info)):
            raise MoslabError("query_failed", "GetFileInformationByHandle failed", {"win32": _win_err()})
        idx = ((info.nFileIndexHigh << 32) | info.nFileIndexLow) & 0xFFFFFFFFFFFF
    finally:
        kernel32.CloseHandle(h)

    drive = os.path.splitdrive(p)[0] + "\\"
    vol = "\\\\.\\" + drive[:2]
    vh = kernel32.CreateFileW(
        vol, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, 0, None,
    )
    if vh == INVALID_HANDLE or vh is None:
        code = _win_err()
        if code == 5:
            # one-line neutral degrade: the UI shows a short note + the index
            return {"available": False, "restricted": True, "reason": "admin",
                    "file_index": idx, "volume": drive[:2]}
        raise MoslabError("open_failed", "The volume cannot be opened", {"win32": code})
    try:
        inp = NTFS_RECORD_INPUT_BUFFER(idx)
        out = ctypes.create_string_buffer(16 + 4096)
        ret = wintypes.DWORD(0)
        ok = kernel32.DeviceIoControl(
            vh, FSCTL_GET_NTFS_FILE_RECORD, ctypes.byref(inp), ctypes.sizeof(inp),
            out, ctypes.sizeof(out), ctypes.byref(ret), None,
        )
        if not ok:
            raise MoslabError("query_failed", "FSCTL_GET_NTFS_FILE_RECORD failed", {"win32": _win_err()})
        return _parse_mft_record(out.raw, idx)
    finally:
        kernel32.CloseHandle(vh)


# ---------------------------------------------------------------- experiment lab

# a single held handle is enough for the two-handle conflict demos
_lab: dict = {"handle": None, "path": None, "share": None, "locked": []}


def hold(path: str, share: str = "rw") -> dict:
    """Open a long-lived handle with the chosen share mode (the occupier)."""
    if share not in SHARE_MODES:
        raise InvalidPathError("Unknown share mode", {"share": share})
    p = _norm(path)
    if not os.path.exists(p):
        raise NotFoundError("The path does not exist", {"path": p})
    release()
    h = kernel32.CreateFileW(
        p, GENERIC_READ | GENERIC_WRITE, SHARE_MODES[share], None, OPEN_EXISTING, 0, None,
    )
    if h == INVALID_HANDLE or h is None:
        raise MoslabError("open_failed", "The target cannot be opened", {"win32": _win_err()})
    _lab.update(handle=h, path=p, share=share, locked=[])
    return {"held": True, "path": p, "share": share}


def release() -> dict:
    """Close the held handle (locks go with it)."""
    h = _lab.get("handle")
    if h is not None:
        kernel32.CloseHandle(h)
    _lab.update(handle=None, path=None, share=None, locked=[])
    return {"held": False}


def probe_open(path: str, share: str = "rw") -> dict:
    """Try one immediate open with a share mode, close right away; the win32
    error code is the observable result (32 = sharing violation)."""
    if share not in SHARE_MODES:
        raise InvalidPathError("Unknown share mode", {"share": share})
    p = _norm(path)
    h = kernel32.CreateFileW(
        p, GENERIC_READ, SHARE_MODES[share], None, OPEN_EXISTING, 0, None,
    )
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        return {"opened": False, "win32": code,
                "kind": _win32_open_error(code), "share": share}
    kernel32.CloseHandle(h)
    return {"opened": True, "share": share}


def _held() -> int:
    h = _lab.get("handle")
    if h is None:
        raise MoslabError("no_held_handle", "Hold a handle first")
    return h


def lock_region(offset: int, length: int) -> dict:
    """LockFileEx (exclusive, fail-immediately) on the held handle."""
    if length <= 0 or offset < 0 or offset + length > 1 << 40:
        raise InvalidPathError("Lock range out of bounds")
    h = _held()
    ov = OVERLAPPED()
    ov.Offset = offset & 0xFFFFFFFF
    ov.OffsetHigh = (offset >> 32) & 0xFFFFFFFF
    if not kernel32.LockFileEx(
        h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0,
        length & 0xFFFFFFFF, (length >> 32) & 0xFFFFFFFF, ctypes.byref(ov),
    ):
        raise MoslabError("lock_failed", "LockFileEx failed", {"win32": _win_err()})
    _lab["locked"].append({"offset": offset, "length": length})
    return {"locked": {"offset": offset, "length": length}, "regions": list(_lab["locked"])}


def unlock_region(offset: int, length: int) -> dict:
    h = _held()
    # UnlockFileEx returns err 87 here on this machine even for a matching
    # region (verified by A/B; the lock itself is alive), so the legacy
    # UnlockFile does the release for the synchronous lab.
    if not kernel32.UnlockFile(
        h, offset & 0xFFFFFFFF, (offset >> 32) & 0xFFFFFFFF,
        length & 0xFFFFFFFF, (length >> 32) & 0xFFFFFFFF,
    ):
        raise MoslabError("unlock_failed", "UnlockFile failed", {"win32": _win_err()})
    _lab["locked"] = [r for r in _lab["locked"] if not (r["offset"] == offset and r["length"] == length)]
    return {"unlocked": {"offset": offset, "length": length}, "regions": list(_lab["locked"])}


def try_read(path: str, offset: int, length: int) -> dict:
    """A second, independent handle reads the range; a locked region yields
    win32 error 33 (the observable of the demo)."""
    length = max(1, min(int(length), READ_WINDOW_MAX))
    p = _norm(path)
    h = kernel32.CreateFileW(
        p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_EXISTING, 0, None,
    )
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        return {"read": False, "win32": code, "kind": _win32_open_error(code)}
    try:
        newpos = ctypes.c_longlong(0)
        if not kernel32.SetFilePointerEx(h, offset, ctypes.byref(newpos), FILE_BEGIN):
            raise MoslabError("seek_failed", "SetFilePointerEx failed", {"win32": _win_err()})
        buf = ctypes.create_string_buffer(length)
        got = wintypes.DWORD(0)
        if not kernel32.ReadFile(h, buf, length, ctypes.byref(got), None):
            code = _win_err()
            return {"read": False, "win32": code,
                    "kind": "lock_violation" if code == ERROR_LOCK_VIOLATION else _win32_open_error(code),
                    "offset": offset, "length": length}
        return {"read": True, "offset": offset, "length": got.value,
                "hex": buf.raw[: got.value].hex()}
    finally:
        kernel32.CloseHandle(h)


def write_bytes(path: str, offset: int, data: str, truncate: bool = False) -> dict:
    """Seek-write raw UTF-8 bytes, optional SetEndOfFile; used by the byte-view
    experiment (the frontend confirms before calling)."""
    payload = data.encode("utf-8")
    if len(payload) > WRITE_PAYLOAD_MAX:
        raise MoslabError("too_large", "The write payload exceeds the cap", {"cap": WRITE_PAYLOAD_MAX})
    if offset < 0:
        raise InvalidPathError("Negative offset")
    p = _norm(path)
    parent = os.path.dirname(p)
    if parent and not os.path.isdir(parent):
        raise NotFoundError("The parent directory does not exist", {"path": parent})
    create = not os.path.exists(p)
    h = kernel32.CreateFileW(
        p, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_ALWAYS, 0, None,
    )
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        return {"written": False, "win32": code, "kind": _win32_open_error(code)}
    try:
        newpos = ctypes.c_longlong(0)
        if not kernel32.SetFilePointerEx(h, offset, ctypes.byref(newpos), FILE_BEGIN):
            raise MoslabError("seek_failed", "SetFilePointerEx failed", {"win32": _win_err()})
        wrote = wintypes.DWORD(0)
        if not kernel32.WriteFile(h, payload, len(payload), ctypes.byref(wrote), None):
            raise MoslabError("write_failed", "WriteFile failed", {"win32": _win_err()})
        if truncate:
            if not kernel32.SetEndOfFile(h):
                raise MoslabError("write_failed", "SetEndOfFile failed", {"win32": _win_err()})
        end = ctypes.c_longlong(0)
        kernel32.SetFilePointerEx(h, 0, ctypes.byref(end), 1)   # FILE_END seek for the size
        return {"written": True, "bytes": wrote.value, "size": end.value, "created": create}
    finally:
        kernel32.CloseHandle(h)


def read_bytes(path: str, offset: int = 0, length: int = READ_WINDOW_MAX) -> dict:
    """One window of file content for the byte view (size capped)."""
    length = max(1, min(int(length), READ_WINDOW_MAX))
    p = _norm(path)
    if not os.path.exists(p):
        raise NotFoundError("The path does not exist", {"path": p})
    h = kernel32.CreateFileW(
        p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_EXISTING, 0, None,
    )
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        return {"read": False, "win32": code, "kind": _win32_open_error(code)}
    try:
        newpos = ctypes.c_longlong(0)
        if not kernel32.SetFilePointerEx(h, offset, ctypes.byref(newpos), FILE_BEGIN):
            raise MoslabError("seek_failed", "SetFilePointerEx failed", {"win32": _win_err()})
        buf = ctypes.create_string_buffer(length)
        got = wintypes.DWORD(0)
        if not kernel32.ReadFile(h, buf, length, ctypes.byref(got), None):
            raise MoslabError("read_failed", "ReadFile failed", {"win32": _win_err()})
        end = ctypes.c_longlong(0)
        kernel32.SetFilePointerEx(h, 0, ctypes.byref(end), 1)
        return {"read": True, "offset": offset, "length": got.value,
                "size": end.value, "hex": buf.raw[: got.value].hex()}
    finally:
        kernel32.CloseHandle(h)


# ---------------------------------------------------------------- native picker
# Browsers do not expose full paths from their own file picker, and the server
# runs on the user's machine (single-user local tool), so the honest paradigm
# is a native IFileOpenDialog shown by the server process: works identically in
# the browser and the pywebview shell, returns a real absolute path, and the
# folder mode (FOS_PICKFOLDERS) serves the directory pages too.

ole32 = ctypes.WinDLL("ole32", use_last_error=True)


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_ulong), ("Data2", ctypes.c_ushort),
                ("Data3", ctypes.c_ushort), ("Data4", ctypes.c_ubyte * 8)]


def _guid(text: str) -> GUID:
    g = GUID()
    parts = text.strip("{}").split("-")
    g.Data1 = int(parts[0], 16)
    g.Data2 = int(parts[1], 16)
    g.Data3 = int(parts[2], 16)
    tail = parts[3] + parts[4]
    for i in range(8):
        g.Data4[i] = int(tail[i * 2: i * 2 + 2], 16)
    return g


CLSID_FILE_OPEN_DIALOG = _guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")
IID_IFILE_OPEN_DIALOG = _guid("D57C7288-D4AD-4768-BE02-9D969532D960")
SIGDN_FILESYSPATH = 0x80058000
FOS_PICKFOLDERS = 0x20
FOS_FORCEFILESYSTEM = 0x40
FOS_FILEMUSTEXIST = 0x1000
COINIT_APARTMENTTHREADED = 0x2
CLSCTX_INPROC_SERVER = 0x1
HRESULT_S_OK = 0
HRESULT_CANCELLED = -2147023673   # HRESULT_FROM_WIN32(ERROR_CANCELLED), 0x800704C7

ole32.CoInitializeEx.argtypes = (ctypes.c_void_p, wintypes.DWORD)
ole32.CoInitializeEx.restype = ctypes.HRESULT
ole32.CoUninitialize.argtypes = ()
ole32.CoCreateInstance.argtypes = (
    ctypes.POINTER(GUID), ctypes.c_void_p, wintypes.DWORD,
    ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p),
)
ole32.CoCreateInstance.restype = ctypes.HRESULT
ole32.CoTaskMemFree.argtypes = (ctypes.c_void_p,)


def _flatten_hr(fn, *args):
    """ctypes auto-raises OSError when a call returns a failing HRESULT;
    flatten it back to the raw integer so callers can branch on the value."""
    try:
        return fn(*args)
    except OSError as e:
        return e.winerror if e.winerror is not None else -1


def _vfunc(obj: int, index: int, restype, *argtypes):
    """COM vtable dispatch: slot `index` of the object's vtable as a callable
    (self passed first by the caller). Failing HRESULTs come back as integers
    instead of ctypes' auto-raised OSError."""
    vtbl = ctypes.cast(ctypes.c_void_p(obj), ctypes.POINTER(ctypes.c_void_p)).contents.value
    slot = ctypes.cast(
        ctypes.c_void_p(vtbl + index * ctypes.sizeof(ctypes.c_void_p)),
        ctypes.POINTER(ctypes.c_void_p),
    ).contents.value
    fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(slot)
    return lambda *args: _flatten_hr(fn, *args)


_picker_lock = threading.Lock()


def pick(kind: str = "file") -> dict:
    """Show one native file/folder dialog (blocking); {"path": None} on cancel."""
    if kind not in ("file", "folder"):
        raise InvalidPathError("Unknown picker kind", {"kind": kind})
    if not _picker_lock.acquire(blocking=False):
        raise MoslabError("dialog_busy", "A picker dialog is already open")
    try:
        hr = _flatten_hr(ole32.CoInitializeEx, None, COINIT_APARTMENTTHREADED)
        com_inited = hr >= 0
        try:
            dialog = ctypes.c_void_p()
            hr = _flatten_hr(
                ole32.CoCreateInstance,
                ctypes.byref(CLSID_FILE_OPEN_DIALOG), None, CLSCTX_INPROC_SERVER,
                ctypes.byref(IID_IFILE_OPEN_DIALOG), ctypes.byref(dialog),
            )
            if hr != HRESULT_S_OK:
                raise MoslabError("dialog_unavailable", "CoCreateInstance failed",
                                  {"hr": f"0x{hr & 0xFFFFFFFF:08X}"})
            try:
                options = wintypes.DWORD()
                _vfunc(dialog.value, 10, ctypes.HRESULT,
                       ctypes.POINTER(wintypes.DWORD))(dialog.value, ctypes.byref(options))
                flags = options.value | FOS_FORCEFILESYSTEM
                flags |= FOS_PICKFOLDERS if kind == "folder" else FOS_FILEMUSTEXIST
                _vfunc(dialog.value, 9, ctypes.HRESULT, wintypes.DWORD)(dialog.value, flags)
                hr = _vfunc(dialog.value, 3, ctypes.HRESULT,
                            wintypes.HWND)(dialog.value, None)   # Show(NULL): no owner window
                if hr != HRESULT_S_OK:
                    # cancellation or an environment refusal both mean "no path"
                    return {"kind": kind, "path": None}
                item = ctypes.c_void_p()
                hr = _vfunc(dialog.value, 20, ctypes.HRESULT,
                            ctypes.POINTER(ctypes.c_void_p))(dialog.value, ctypes.byref(item))
                if hr != HRESULT_S_OK or not item.value:
                    return {"kind": kind, "path": None}
                try:
                    name_ptr = ctypes.c_void_p()
                    hr = _vfunc(item.value, 5, ctypes.HRESULT, ctypes.c_int,
                                ctypes.POINTER(ctypes.c_void_p))(item.value, SIGDN_FILESYSPATH,
                                                                 ctypes.byref(name_ptr))
                    if hr != HRESULT_S_OK or not name_ptr.value:
                        return {"kind": kind, "path": None}
                    try:
                        path = ctypes.wstring_at(name_ptr.value)
                    finally:
                        ole32.CoTaskMemFree(name_ptr.value)
                    return {"kind": kind, "path": path}
                finally:
                    _vfunc(item.value, 2, ctypes.HRESULT)(item.value)   # IShellItem.Release
            finally:
                _vfunc(dialog.value, 2, ctypes.HRESULT)(dialog.value)   # IFileDialog.Release
        finally:
            if com_inited:
                ole32.CoUninitialize()
    finally:
        _picker_lock.release()


# ---------------------------------------------------------------- directory tree / path lab (dirtree)

DIR_LIST_MAX = 200   # single-level cap: one user-triggered expand per call, never a drive walk


def _probe_attrs(path: str) -> int | None:
    """GetFileAttributesW, or None when the path does not resolve."""
    v = kernel32.GetFileAttributesW(path)
    return None if v == INVALID_FILE_ATTRIBUTES else v


# Explorer-style localized folder names, cached for the session like Files'
# StorageCacheService (bounded; the entries are cheap so a reset beats an LRU)
_localized_cache: dict[str, str | None] = {}
_LOCALIZED_CACHE_MAX = 4096


def _localized_name(dirpath: str) -> str | None:
    """Localized folder name from desktop.ini ([.ShellClassInfo]
    LocalizedResourceName). The shell only honors it for directories carrying
    ReadOnly|System without a reparse tag (the same gate Files uses, matching
    Explorer); an @-prefixed value resolves through SHLoadIndirectString."""
    if dirpath in _localized_cache:
        return _localized_cache[dirpath]
    name = None
    ini = os.path.join(dirpath, "desktop.ini")
    if os.path.isfile(ini):
        buf = ctypes.create_unicode_buffer(520)
        if kernel32.GetPrivateProfileStringW(
            ".ShellClassInfo", "LocalizedResourceName", "", buf, 520, ini
        ) and buf.value.strip():
            raw = buf.value.strip()
            if raw.startswith("@"):
                out = ctypes.create_unicode_buffer(520)
                if shlwapi.SHLoadIndirectString(raw, out, 520, None) == 0:
                    name = out.value.strip() or None
            else:
                name = raw
    if len(_localized_cache) >= _LOCALIZED_CACHE_MAX:
        _localized_cache.clear()
    _localized_cache[dirpath] = name
    return name


def _dir_entry(parent: str, data) -> dict:
    """Badge inputs for one find-data record: attributes, reparse tag (the
    find data carries it in dwReserved0, no extra call), link count via one
    attribute-only handle; reparse entries open without following."""
    attrs = data.dwFileAttributes
    is_dir = bool(attrs & 0x10)
    name = data.cFileName
    entry: dict = {
        "name": name,
        "is_dir": is_dir,
        "size": 0 if is_dir else (data.nFileSizeHigh << 32) | data.nFileSizeLow,
        "attributes": {"raw": f"0x{attrs:08X}", "flags": _decode_attrs(attrs)},
        "times": {
            "creation": _ft_to_iso(data.ftCreationTime),
            "last_write": _ft_to_iso(data.ftLastWriteTime),
        },
    }
    if attrs & 0x400:
        tag = data.dwReserved0
        kind = {IO_REPARSE_TAG_MOUNT_POINT: "junction",
                IO_REPARSE_TAG_SYMLINK: "symlink"}.get(tag, "other")
        entry["reparse"] = {"tag": f"0x{tag:08X}", "kind": kind}
    full = os.path.join(parent, name)
    if is_dir and (attrs & (FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_SYSTEM)) and not (attrs & 0x400):
        localized = _localized_name(full)
        if localized:
            entry["localized"] = localized
    flags = FILE_FLAG_BACKUP_SEMANTICS | (FILE_FLAG_OPEN_REPARSE_POINT if attrs & 0x400 else 0)
    h, err = _open_meta(full, flags)
    if h is None:
        entry["handle_error"] = {"win32": err, "kind": _win32_open_error(err)}
    else:
        try:
            info = BY_HANDLE_FILE_INFORMATION()
            if kernel32.GetFileInformationByHandle(h, ctypes.byref(info)):
                entry["link_count"] = info.nNumberOfLinks
        finally:
            kernel32.CloseHandle(h)
    return entry


def list_dir(path: str, limit: int = DIR_LIST_MAX) -> dict:
    """One directory level, directories first, names case-insensitive. Each
    expand is a user-triggered call and carries at most DIR_LIST_MAX badge
    lookups (one attribute handle per listed entry); the truncated flag
    states how many more exist beyond the cap."""
    p = _norm(path)
    limit = max(1, min(int(limit or DIR_LIST_MAX), DIR_LIST_MAX))
    if not os.path.isdir(p):
        raise NotFoundError("The directory does not exist", {"path": p})
    data = wintypes.WIN32_FIND_DATAW()
    h = kernel32.FindFirstFileW(os.path.join(p, "*"), ctypes.byref(data))
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        raise MoslabError(_op_error(code) if code in _OP_ERRORS else "query_failed",
                          "FindFirstFileW failed", {"win32": code, "path": p})
    entries: list[dict] = []
    scanned = 0
    try:
        while True:
            name = data.cFileName
            if name not in (".", ".."):
                scanned += 1
                if len(entries) < limit:
                    entries.append(_dir_entry(p, data))
            if not kernel32.FindNextFileW(h, ctypes.byref(data)):
                break
    finally:
        kernel32.FindClose(h)
    entries.sort(key=lambda e: (not e["is_dir"], e["name"].casefold()))
    return {"path": p, "entries": entries, "scanned": scanned,
            "truncated": scanned > len(entries), "limit": limit}


def resolve_path(base: str, rel: str) -> dict:
    """Per-component resolution of a relative path (MOS 4.2.3): '.' stays,
    '..' climbs (staying at the drive root is reported), a junction/symlink
    component jumps to its substitute name, a missing component keeps
    synthesizing and is flagged. Live contrast: GetFullPathNameW (pure string
    synthesis, never touches the disk) vs GetFinalPathNameByHandle (kernel
    canonical form of where the walk actually landed)."""
    b = _norm(base)
    if not os.path.isdir(b):
        raise NotFoundError("The base directory does not exist", {"path": b})
    cur = b
    steps: list[dict] = [{"action": "start", "component": b, "path": b}]
    for comp in (rel or "").replace("/", "\\").split("\\"):
        if not comp or comp == ".":
            if comp:
                steps.append({"action": "stay", "component": comp, "path": cur})
            continue
        if comp == "..":
            parent = os.path.dirname(cur)
            if parent == cur:
                steps.append({"action": "root", "component": comp, "path": cur})
            else:
                cur = parent
                steps.append({"action": "up", "component": comp, "path": cur})
            continue
        nxt = os.path.join(cur, comp)
        attrs = _probe_attrs(nxt)
        if attrs is None:
            steps.append({"action": "missing", "component": comp, "path": nxt})
            cur = nxt
        elif attrs & 0x400:
            info = reparse_info(nxt)
            cur = info.get("substitute") or nxt
            # reparse_info spells a mount point "mount_point"; the tree badges
            # and these actions share the friendlier junction/symlink wording
            if info.get("tag") == "0xA0000003":
                act = "junction"
            elif info.get("tag") == "0xA000000C":
                act = "symlink"
            else:
                act = "reparse"
            steps.append({"action": act, "component": comp,
                          "path": nxt, "followed": cur})
        else:
            cur = nxt
            steps.append({"action": "enter" if attrs & 0x10 else "file",
                          "component": comp, "path": cur})
    joined = os.path.join(b, rel) if (rel or "").strip() else b
    fullpath = ""
    n = kernel32.GetFullPathNameW(joined, 0, None, None)
    if n:
        buf = ctypes.create_unicode_buffer(n)
        if kernel32.GetFullPathNameW(joined, n, buf, None):
            fullpath = buf.value
    final, final_error = "", None
    if _probe_attrs(cur) is None:
        final_error = {"kind": "not_found"}
    else:
        h, err = _open_meta(cur)
        if h is None:
            final_error = {"kind": _win32_open_error(err), "win32": err}
        else:
            try:
                m = kernel32.GetFinalPathNameByHandleW(h, None, 0, 0)
                if m:
                    fbuf = ctypes.create_unicode_buffer(m)
                    if kernel32.GetFinalPathNameByHandleW(h, fbuf, m, 0):
                        final = fbuf.value.replace("\\\\?\\", "")
            finally:
                kernel32.CloseHandle(h)
    return {"base": b, "rel": rel, "steps": steps, "synthesized": cur,
            "fullpath": fullpath, "final": final, "final_error": final_error}


def mkdir(path: str) -> dict:
    p = _norm(path)
    if not kernel32.CreateDirectoryW(p, None):
        code = _win_err()
        raise MoslabError(_op_error(code), "CreateDirectoryW failed",
                          {"win32": code, "path": p})
    return {"created": p, "kind": "directory"}


def rmdir(path: str) -> dict:
    p = _norm(path)
    if not os.path.isdir(p):
        raise NotFoundError("The directory does not exist", {"path": p})
    if not kernel32.RemoveDirectoryW(p):
        code = _win_err()
        raise MoslabError(_op_error(code), "RemoveDirectoryW failed",
                          {"win32": code, "path": p})
    return {"removed": p, "kind": "directory"}


def rename(src: str, dst: str) -> dict:
    s = _norm(src)
    d = _norm(dst)
    if s == d:
        raise InvalidPathError("Source and destination are the same path")
    if not os.path.exists(s):
        raise NotFoundError("The source path does not exist", {"path": s})
    if not kernel32.MoveFileExW(s, d, 0):   # no REPLACE_EXISTING: an existing target is refused
        code = _win_err()
        raise MoslabError(_op_error(code), "MoveFileExW failed",
                          {"win32": code, "src": s, "dst": d})
    return {"from": s, "to": d, "kind": "renamed"}


def create_hardlink(target: str, link: str) -> dict:
    """Hard share (MOS 4.3.4): a second directory entry for the same file
    (same FileIndex, link count +1). Same-volume only; files only."""
    t = _norm(target)
    l = _norm(link)
    if not os.path.isfile(t):
        raise NotFoundError("The target file does not exist", {"path": t})
    if not kernel32.CreateHardLinkW(l, t, None):
        code = _win_err()
        raise MoslabError(_op_error(code), "CreateHardLinkW failed",
                          {"win32": code, "link": l, "target": t})
    return {"kind": "hardlink", "link": l, "target": t}


def create_symlink(target: str, link: str) -> dict:
    """Symbolic share (MOS 4.3.4). The unprivileged-create flag needs a
    developer-mode system; pre-1703 systems grant the privilege to admins,
    so a 1314 failure retries once without the flag."""
    t = _norm(target)
    l = _norm(link)
    if not os.path.exists(t):
        raise NotFoundError("The target path does not exist", {"path": t})
    flag = SYMBOLIC_LINK_FLAG_DIRECTORY if os.path.isdir(t) else SYMBOLIC_LINK_FLAG_FILE
    if not kernel32.CreateSymbolicLinkW(l, t, flag | SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE):
        code = _win_err()
        if code != ERROR_PRIVILEGE_NOT_HELD:
            raise MoslabError(_op_error(code), "CreateSymbolicLinkW failed",
                              {"win32": code, "link": l, "target": t})
        if not kernel32.CreateSymbolicLinkW(l, t, flag):
            code = _win_err()
            raise MoslabError(_op_error(code), "CreateSymbolicLinkW failed",
                              {"win32": code, "link": l, "target": t})
    return {"kind": "symlink", "link": l, "target": t,
            "directory": flag == SYMBOLIC_LINK_FLAG_DIRECTORY}


def create_junction(link: str, target: str) -> dict:
    """Directory junction (mount-point reparse): the substitute name is
    \\\\??\\ + target, written with FSCTL_SET_REPARSE_POINT on an opened
    (non-following) handle. The link directory is created empty here."""
    t = _norm(target)
    l = _norm(link)
    if not os.path.isdir(t):
        raise NotFoundError("The target directory does not exist", {"path": t})
    created_here = False
    if os.path.isdir(l):
        if any(os.scandir(l)):
            raise MoslabError("dir_not_empty", "The link directory is not empty", {"path": l})
    elif os.path.exists(l):
        raise MoslabError("already_exists", "The link path exists and is not a directory",
                          {"path": l})
    else:
        if not kernel32.CreateDirectoryW(l, None):
            code = _win_err()
            raise MoslabError(_op_error(code), "CreateDirectoryW failed",
                              {"win32": code, "path": l})
        created_here = True
    sub = "\\\\??\\" + t
    sub_buf = sub.encode("utf-16-le") + b"\x00\x00"
    data_len = 8 + len(sub_buf)   # 4 offset/count fields + path buffer
    buf = struct.pack("<IHH", IO_REPARSE_TAG_MOUNT_POINT, data_len, 0)
    buf += struct.pack("<HHHH", 0, len(sub_buf) - 2, len(sub_buf), 0)
    buf += sub_buf
    h = kernel32.CreateFileW(
        l, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, None,
    )
    if h == INVALID_HANDLE or h is None:
        code = _win_err()
        if created_here:
            kernel32.RemoveDirectoryW(l)   # don't leave an empty stub behind
        raise MoslabError(_op_error(code), "The link directory cannot be opened",
                          {"win32": code, "path": l})
    try:
        ret = wintypes.DWORD()
        if not kernel32.DeviceIoControl(h, FSCTL_SET_REPARSE_POINT, buf, len(buf),
                                        None, 0, ctypes.byref(ret), None):
            code = _win_err()
            # win32 1 (invalid function) shows up on volumes without reparse
            # support and in environments that intercept this FSCTL; reading
            # and resolving junctions is unaffected there
            kind = "op_unsupported" if code == 1 else _op_error(code)
            if created_here:
                kernel32.RemoveDirectoryW(l)   # don't leave an empty stub behind
            raise MoslabError(kind, "FSCTL_SET_REPARSE_POINT failed",
                              {"win32": code, "path": l})
    finally:
        kernel32.CloseHandle(h)
    return {"kind": "junction", "link": l, "target": t}


def delete_entry(path: str) -> dict:
    """Remove one link or empty directory (DeleteFileW / RemoveDirectoryW);
    never recursive, so a non-empty directory refuses with dir_not_empty.
    For a Recycle-Bin delete see recycle_entry (the shell companion)."""
    p = _norm(path)
    if os.path.isdir(p):
        if not kernel32.RemoveDirectoryW(p):
            code = _win_err()
            raise MoslabError(_op_error(code), "RemoveDirectoryW failed",
                              {"win32": code, "path": p})
        return {"removed": p, "kind": "directory"}
    if not os.path.lexists(p):
        raise NotFoundError("The path does not exist", {"path": p})
    if not kernel32.DeleteFileW(p):
        code = _win_err()
        raise MoslabError(_op_error(code), "DeleteFileW failed",
                          {"win32": code, "path": p})
    return {"removed": p, "kind": "file"}


def recycle_entry(path: str) -> dict:
    """Move one path into the Recycle Bin (SHFileOperationW with
    FOF_ALLOWUNDO, no dialogs raised). Unlike the permanent delete_entry the
    shell happily takes a non-empty directory tree; undo information stays in
    the bin. Volumes without a recycle bin permanently delete instead (shell
    behavior). The failure surface is the raw DE_ shell code, not GetLastError."""
    p = _norm(path)
    if not os.path.lexists(p):
        raise NotFoundError("The path does not exist", {"path": p})
    op = SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = p + "\x00"   # multi-string buffer: the caller adds one null, ctypes the second
    op.pTo = None
    op.fFlags = FOF_ALLOWUNDO | FOF_NO_UI
    ret = shell32.SHFileOperationW(ctypes.byref(op))
    if ret != 0 or op.fAnyOperationsAborted:
        raise MoslabError("op_failed", "SHFileOperationW failed",
                          {"shell": ret, "path": p,
                           "aborted": bool(op.fAnyOperationsAborted)})
    return {"removed": p, "kind": "recycle"}
