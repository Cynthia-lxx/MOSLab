# -*- coding: utf-8 -*-
"""Change-log observatory core (MOS 4.3.6 journaling FS, live).

Directory-level stream: ReadDirectoryChangesW on one global watcher
session (one watched directory at a time). A daemon thread does blocking
reads; stop() breaks the loop with CancelIoEx so network or removable
paths can never hang the shutdown. Events land in a bounded deque with
monotonically increasing sequence numbers; clients poll
events(since=seq). Rename pairs are merged into one event server-side.

The Files reference (Refs\\Files-main, FolderSearch.cs:616-673) informs
two guards: paths on non-fixed drives or non-NTFS/ReFS volumes are
flagged timeout_protected before watching starts (the same
RequiresFindTimeout judgment), and reparse tag classes (name-surrogate /
cloud family) are exported for the UI instead of being recursed into.

Volume-level USN change journal: FSCTL_QUERY_USN_JOURNAL +
FSCTL_READ_USN_JOURNAL on \\\\.\\X: need GENERIC_READ, which Windows
only grants to elevated processes — non-admin callers get a restricted
marker (the frontend shows the one-line neutral note and stays on
directory-level events only).
"""
from __future__ import annotations

import ctypes
import os
import struct
import threading
from collections import deque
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

FILE_LIST_DIRECTORY = 0x0001
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000

FILE_NOTIFY_CHANGE_FILE_NAME = 0x0001
FILE_NOTIFY_CHANGE_DIR_NAME = 0x0002
FILE_NOTIFY_CHANGE_ATTRIBUTES = 0x0004
FILE_NOTIFY_CHANGE_SIZE = 0x0008
FILE_NOTIFY_CHANGE_LAST_WRITE = 0x0010
WATCH_FILTERS = (
    FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME
    | FILE_NOTIFY_CHANGE_ATTRIBUTES | FILE_NOTIFY_CHANGE_SIZE
    | FILE_NOTIFY_CHANGE_LAST_WRITE
)

FILE_ACTION_NAMES = {1: "added", 2: "removed", 3: "modified"}

WATCH_BUFFER_BYTES = 64 * 1024
EVENT_BUFFER_MAX = 2000
EVENTS_PULL_MAX = 400

DRIVE_FIXED = 3
USN_FS_NAMES = {"NTFS", "ReFS"}

ERROR_OPERATION_ABORTED = 995

FSCTL_QUERY_USN_JOURNAL = 0x000900F4   # CTL_CODE(FILE_DEVICE_FILE_SYSTEM, 61, METHOD_NEITHER, FILE_ANY_ACCESS)
FSCTL_READ_USN_JOURNAL = 0x000900B8    # CTL_CODE(FILE_DEVICE_FILE_SYSTEM, 46, METHOD_NEITHER, FILE_ANY_ACCESS)

USN_READ_BYTES = 128 * 1024            # one snapshot reads at most this much journal bytes
USN_RECORDS_MAX_DEFAULT = 200

USN_REASON_NAMES = [
    (0x00000001, "DATA_OVERWRITE"),
    (0x00000002, "DATA_EXTEND"),
    (0x00000004, "DATA_TRUNCATION"),
    (0x00000010, "NAMED_DATA_OVERWRITE"),
    (0x00000020, "NAMED_DATA_EXTEND"),
    (0x00000040, "NAMED_DATA_TRUNCATION"),
    (0x00000100, "FILE_CREATE"),
    (0x00000200, "FILE_DELETE"),
    (0x00000400, "EA_CHANGE"),
    (0x00000800, "SECURITY_CHANGE"),
    (0x00001000, "RENAME_OLD_NAME"),
    (0x00002000, "RENAME_NEW_NAME"),
    (0x00004000, "INDEXABLE_CHANGE"),
    (0x00008000, "BASIC_INFO_CHANGE"),
    (0x00010000, "HARD_LINK_CHANGE"),
    (0x00020000, "INTEGRITY_CHANGE"),
    (0x80000000, "CLOSE"),
]

# ---------------------------------------------------------------- structures


class FILE_NOTIFY_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("NextEntryOffset", ctypes.c_uint32),
        ("Action", ctypes.c_uint32),
        ("FileNameLength", ctypes.c_uint32),
        ("FileName", ctypes.c_wchar * 1),
    ]


class USN_JOURNAL_DATA(ctypes.Structure):
    _fields_ = [
        ("UsnJournalID", ctypes.c_uint64),
        ("NextUsn", ctypes.c_uint64),
        ("FirstUsn", ctypes.c_uint64),
        ("MaxSize", ctypes.c_uint64),
        ("MaxSizeDelta", ctypes.c_uint64),
        ("AllocDelta", ctypes.c_uint64),
        ("Threshold", ctypes.c_uint64),
    ]


class READ_USN_JOURNAL_PARAMS(ctypes.Structure):
    _fields_ = [
        ("UsnJournalID", ctypes.c_uint64),
        ("StartUsn", ctypes.c_uint64),
    ]


def _set_argtypes() -> None:
    """64-bit handles truncate without explicit argtypes (standing rule)."""
    kernel32.CreateFileW.argtypes = (
        ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
    )
    kernel32.CreateFileW.restype = ctypes.c_void_p
    kernel32.ReadDirectoryChangesW.argtypes = (
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
        ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p, ctypes.c_void_p,
    )
    kernel32.ReadDirectoryChangesW.restype = ctypes.c_int
    kernel32.CancelIoEx.argtypes = (ctypes.c_void_p, ctypes.c_void_p)
    kernel32.CancelIoEx.restype = ctypes.c_int
    kernel32.DeviceIoControl.argtypes = (
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
        ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
    )
    kernel32.DeviceIoControl.restype = ctypes.c_int
    kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
    kernel32.CloseHandle.restype = ctypes.c_int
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


_set_argtypes()

# ---------------------------------------------------------------- watcher session

_state: dict = {
    "path": None,
    "subtree": True,
    "handle": None,
    "thread": None,
    "seq": 0,
    "events": deque(maxlen=EVENT_BUFFER_MAX),
    "dropped": 0,
    "timeout_protected": False,
    "fs_name": "",
    "started": None,
    "error": None,
}
_lock = threading.RLock()   # reentrant: stop() snapshots inside the held lock


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="milliseconds")


def _volume_guard(path: str) -> tuple[bool, str]:
    """Files-derived judgment: non-fixed drives or non-NTFS/ReFS volumes get
    the timeout-protection mark (FolderSearch.cs RequiresFindTimeout)."""
    root = os.path.splitdrive(path)[0] + "\\"
    fixed = kernel32.GetDriveTypeW(root) == DRIVE_FIXED
    fs_name = ""
    buf = ctypes.create_unicode_buffer(64)
    if kernel32.GetVolumeInformationW(root, None, 0, None, None, None, buf, 64):
        fs_name = buf.value
    return (fixed and fs_name in USN_FS_NAMES), fs_name


def _parse_notifications(data: bytes, seq_start: int) -> tuple[list[dict], int]:
    """One ReadDirectoryChangesW batch -> event dicts; rename old+new pairs
    merge into a single event."""
    events: list[dict] = []
    seq = seq_start
    pending_old: str | None = None
    pos = 0
    ts = _now_iso()
    while pos + 12 <= len(data):
        next_off, action, name_len = struct.unpack_from("<III", data, pos)
        raw = data[pos + 12: pos + 12 + name_len]
        name = raw.decode("utf-16-le", errors="replace").rstrip("\x00")
        if action == 4:                      # RENAMED_OLD_NAME — hold for the pair
            pending_old = name
        else:
            if action == 5 and pending_old is not None:
                events.append({"seq": seq, "ts": ts, "action": "renamed",
                               "path": name, "old": pending_old})
                seq += 1
                pending_old = None
            else:
                if pending_old is not None:  # unpaired old name flushes alone
                    events.append({"seq": seq, "ts": ts, "action": "renamed",
                                   "path": pending_old, "old": None})
                    seq += 1
                    pending_old = None
                events.append({"seq": seq, "ts": ts,
                               "action": FILE_ACTION_NAMES.get(action, f"action_{action}"),
                               "path": name, "old": None})
                seq += 1
        if next_off == 0:
            break
        pos += next_off
    if pending_old is not None:
        events.append({"seq": seq, "ts": ts, "action": "renamed",
                       "path": pending_old, "old": None})
        seq += 1
    return events, seq


def _watch_loop(ready: threading.Event) -> None:
    """Synchronous blocking reader. CancelIoEx from stop() breaks the pending
    read with ERROR_OPERATION_ABORTED. ready signals just before the first
    read is issued: the blocking call itself registers the watch, so the
    un-registered window is only a thread-schedule slice (tests wait 100 ms
    before mutating to stay clear of it)."""
    handle = _state["handle"]
    subtree = _state["subtree"]
    returned = ctypes.c_uint32(0)
    ready.set()
    while True:
        buf = ctypes.create_string_buffer(WATCH_BUFFER_BYTES)
        ok = kernel32.ReadDirectoryChangesW(
            handle, buf, WATCH_BUFFER_BYTES, 1 if subtree else 0,
            WATCH_FILTERS, ctypes.byref(returned), None, None,
        )
        if not ok:
            err = _win_err()
            if err != ERROR_OPERATION_ABORTED:   # stop() cancels the pending read
                with _lock:
                    _state["error"] = f"win32 {err}"
            break
        if returned.value == 0:
            # buffer overflow: the system dropped notifications while we parsed
            with _lock:
                _state["dropped"] += 1
            continue
        with _lock:
            # seq numbers start at 1: since=0 polling uses `seq > since`, so
            # an event numbered 0 would be invisible to the first poll
            events, seq = _parse_notifications(buf.raw[:returned.value], _state["seq"] + 1)
            _state["seq"] = seq
            _state["events"].extend(events)


def start(path: str, subtree: bool = True) -> dict:
    p = _norm(path)
    if not os.path.isdir(p):
        raise NotFoundError("The directory does not exist", {"path": p})

    stop()   # one session at a time: drop the previous watch silently

    guarded, fs_name = _volume_guard(p)
    handle = kernel32.CreateFileW(
        p, FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None,
    )
    if handle == INVALID_HANDLE or handle is None:
        code = _win_err()
        raise MoslabError(_win32_open_error(code), "The directory cannot be watched",
                          {"win32": code})

    with _lock:
        _state.update({
            "path": p, "subtree": bool(subtree), "handle": handle,
            "seq": 0, "events": deque(maxlen=EVENT_BUFFER_MAX), "dropped": 0,
            "timeout_protected": not guarded, "fs_name": fs_name,
            "started": _now_iso(), "error": None,
        })
        ready = threading.Event()
        _state["thread"] = threading.Thread(target=_watch_loop, args=(ready,),
                                            daemon=True, name="fswatch-reader")
        _state["thread"].start()
    ready.wait(timeout=3)          # the first read is issued before we return
    snap = snapshot()
    if snap["error"] is not None or not snap["running"]:
        stop()                     # first read failed: release the handle now
    return snap


def stop() -> dict:
    with _lock:
        handle = _state["handle"]
        thread = _state["thread"]
        if handle is None:
            return snapshot()
        _state["handle"] = None
        _state["thread"] = None
    kernel32.CancelIoEx(handle, None)        # break the blocking read
    if thread is not None:
        thread.join(timeout=3)
    kernel32.CloseHandle(handle)
    return snapshot()


def events(since: int = 0, limit: int = EVENTS_PULL_MAX) -> dict:
    with _lock:
        rows = [e for e in _state["events"] if e["seq"] > since]
        return {
            "events": rows[: max(0, limit)],
            "last_seq": _state["seq"],
            "running": _state["handle"] is not None,
            "dropped": _state["dropped"],
            "error": _state["error"],
        }


def snapshot() -> dict:
    with _lock:
        return {
            "running": _state["handle"] is not None,
            "path": _state["path"],
            "subtree": _state["subtree"],
            "timeout_protected": _state["timeout_protected"],
            "fs_name": _state["fs_name"],
            "started": _state["started"],
            "total": _state["seq"],
            "dropped": _state["dropped"],
            "error": _state["error"],
        }

# ---------------------------------------------------------------- USN journal


def _decode_reason(bits: int) -> list[str]:
    return [name for mask, name in USN_REASON_NAMES if bits & mask]


def _parse_usn_records(data: bytes, max_records: int, start_usn: int = 0) -> list[dict]:
    records: list[dict] = []
    pos = 8   # the first 8 bytes are the journal's NextUsn after this read
    while pos + 8 <= len(data) and len(records) < max_records:
        (rec_len, major, _minor, file_id, parent_id, reason, _source,
         _sec_id, attrs, name_len, name_off) = struct.unpack_from("<IHHQQIIIIHH", data, pos)
        if rec_len < 8 or pos + rec_len > len(data):
            break
        if major != 2:
            break                            # only V2 on 64-bit Win32 paths
        raw = data[pos + name_off: pos + name_off + name_len]
        name = raw.decode("utf-16-le", errors="replace").rstrip("\x00")
        records.append({
            "usn": f"0x{start_usn + pos:016X}",   # a record's USN is the offset it sits at
            "file_id": f"0x{file_id:016X}",
            "parent_id": f"0x{parent_id:016X}",
            "reason": reason,
            "reasons": _decode_reason(reason),
            "attributes": attrs,
            "name": name,
        })
        pos += rec_len
    return records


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


def _device_ioctl(handle: int, code: int, inbuf, outsize: int) -> bytes:
    outbuf = ctypes.create_string_buffer(outsize)
    returned = ctypes.c_uint32(0)
    ok = kernel32.DeviceIoControl(
        handle, code,
        ctypes.byref(inbuf) if inbuf is not None else None,
        ctypes.sizeof(inbuf) if inbuf is not None else 0,
        outbuf, outsize, ctypes.byref(returned), None,
    )
    if not ok:
        raise MoslabError("query_failed", "DeviceIoControl failed",
                          {"win32": _win_err(), "ioctl": f"0x{code:X}"})
    return outbuf.raw[:returned.value]


ERROR_ACCESS_DENIED = 5
ERROR_INVALID_PARAMETER = 87
ERROR_JOURNAL_NOT_ACTIVE = 1172


def volumes() -> list[dict]:
    bitmask = kernel32.GetLogicalDrives()
    result = []
    for i in range(26):
        if not (bitmask >> i) & 1:
            continue
        letter = chr(ord("A") + i)
        root = f"{letter}:\\"
        dtype = kernel32.GetDriveTypeW(root)
        fs_name = ""
        buf = ctypes.create_unicode_buffer(64)
        if kernel32.GetVolumeInformationW(root, None, 0, None, None, None, buf, 64):
            fs_name = buf.value
        result.append({
            "letter": f"{letter}:",
            "fs": fs_name or "—",
            "drive_type": {0: "unknown", 1: "removable", 2: "removable", 3: "fixed",
                           4: "remote", 5: "cdrom", 6: "ramdisk"}.get(dtype, "unknown"),
            "usn_capable": fs_name in USN_FS_NAMES,
        })
    return result


def usn_read(letter: str, max_records: int = USN_RECORDS_MAX_DEFAULT) -> dict:
    """One-shot snapshot of the most recent journal records. Admin-gated:
    GENERIC_READ on \\\\.\\X: is what Windows restricts, so a non-admin
    caller gets the restricted marker instead of raw noise. A denied FSCTL
    maps to the same restricted marker; a volume without an active journal
    gets its own neutral error instead of a raw DeviceIoControl failure."""
    letter = (letter or "").strip().rstrip("\\/")[:2] or "C:"
    if not is_admin():
        return {"restricted": True, "letter": letter, "records": []}
    max_records = max(1, min(int(max_records), 1000))
    handle = _open_volume(letter)
    try:
        try:
            jdata = _device_ioctl(handle, FSCTL_QUERY_USN_JOURNAL, None, ctypes.sizeof(USN_JOURNAL_DATA))
        except MoslabError as e:
            code = e.detail.get("win32")
            if code == ERROR_ACCESS_DENIED:
                return {"restricted": True, "letter": letter, "records": []}
            if code in (ERROR_INVALID_PARAMETER, ERROR_JOURNAL_NOT_ACTIVE):
                raise MoslabError("journal_inactive", "The change journal is not active on this volume",
                                  {"win32": code, "letter": letter}) from e
            raise
        journal = USN_JOURNAL_DATA.from_buffer_copy(jdata)
        start_usn = max(journal.FirstUsn, journal.NextUsn - USN_READ_BYTES)
        params = READ_USN_JOURNAL_PARAMS(journal.UsnJournalID, start_usn)
        try:
            blob = _device_ioctl(handle, FSCTL_READ_USN_JOURNAL, params, USN_READ_BYTES + 8)
        except MoslabError as e:
            if e.detail.get("win32") == ERROR_ACCESS_DENIED:
                return {"restricted": True, "letter": letter, "records": []}
            raise
        records = _parse_usn_records(blob, max_records, start_usn)
        return {
            "restricted": False,
            "letter": letter,
            "journal": {
                "id": f"0x{journal.UsnJournalID:016X}",
                "next_usn": f"0x{journal.NextUsn:016X}",
                "first_usn": f"0x{journal.FirstUsn:016X}",
                "max_size": journal.MaxSize,
                "alloc_delta": journal.AllocDelta,
            },
            "records": records,
            "read_from": f"0x{start_usn:016X}",
        }
    finally:
        kernel32.CloseHandle(handle)
