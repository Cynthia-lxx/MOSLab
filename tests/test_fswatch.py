# -*- coding: utf-8 -*-
"""fswatch tests: synthetic byte-stream parsers, the event ring buffer and
real watcher start/stop on a temp directory. USN volume queries depend on
the caller's elevation, so they assert the branch actually reachable here
(restricted marker without admin, structured payload with admin)."""
import ctypes
import os
import struct
import time

import pytest

from moslab.core import fswatch
from moslab.core.errors import MoslabError, NotFoundError


# ---------------------------------------------------------------- notification parser

def _notif(action: int, name: str, next_off: int) -> bytes:
    raw = name.encode("utf-16-le")
    return struct.pack("<III", next_off, action, len(raw)) + raw


def test_parse_notifications_basic_actions():
    # two entries, no rename pair: added then modified
    blob = _notif(1, "a.txt", 12 + 10) + _notif(3, "a.txt", 0)
    events, seq = fswatch._parse_notifications(blob, 100)
    assert len(events) == 2
    assert events[0]["action"] == "added" and events[0]["path"] == "a.txt"
    assert events[1]["action"] == "modified"
    assert [e["seq"] for e in events] == [100, 101]
    assert seq == 102


def test_parse_notifications_rename_pair_merges():
    blob = _notif(4, "old.txt", 12 + 14) + _notif(5, "new.txt", 0)
    events, _ = fswatch._parse_notifications(blob, 0)
    assert len(events) == 1
    assert events[0]["action"] == "renamed"
    assert events[0]["old"] == "old.txt" and events[0]["path"] == "new.txt"


def test_parse_notifications_unpaired_old_flushes():
    blob = _notif(4, "lonely.txt", 0)
    events, _ = fswatch._parse_notifications(blob, 0)
    assert len(events) == 1
    assert events[0]["action"] == "renamed" and events[0]["old"] is None
    assert events[0]["path"] == "lonely.txt"


def test_parse_notifications_old_then_create_flushes_old_first():
    blob = _notif(4, "old.txt", 12 + 14) + _notif(1, "made.txt", 0)
    events, _ = fswatch._parse_notifications(blob, 5)
    assert events[0]["path"] == "old.txt" and events[0]["old"] is None
    assert events[1]["action"] == "added" and events[1]["seq"] == 6


# ---------------------------------------------------------------- USN record parser

def _usn_v2(file_id: int, parent_id: int, reason: int, name: str) -> bytes:
    raw = name.encode("utf-16-le")
    rec_len = 4 + 2 + 2 + 8 + 8 + 4 + 4 + 4 + 4 + 2 + 2 + len(raw)
    head = struct.pack("<IHH", rec_len, 2, 0)
    body = struct.pack("<QQIIII", file_id, parent_id, reason, 0, 0, 0)
    tail = struct.pack("<HH", len(raw), 4 + 2 + 2 + 8 + 8 + 4 + 4 + 4 + 4 + 2 + 2)
    return head + body + tail + raw


def test_parse_usn_records_fields_and_reasons():
    r1 = _usn_v2(0x1001, 0x5, 0x2 | 0x80000000, "report.docx")   # DATA_EXTEND | CLOSE
    r2 = _usn_v2(0x1002, 0x5, 0x100, "made.txt")
    blob = struct.pack("<Q", 0x1234) + r1 + r2
    records = fswatch._parse_usn_records(blob, 10, 0x8000)
    assert len(records) == 2
    assert records[0]["name"] == "report.docx"
    assert records[0]["usn"] == "0x0000000000008008"   # start + 8 (NextUsn slot)
    assert records[1]["usn"] == "0x000000000000804A"   # start + 8 + len(r1)
    assert records[0]["file_id"] == "0x0000000000001001"
    assert records[0]["parent_id"] == "0x0000000000000005"
    assert "DATA_EXTEND" in records[0]["reasons"] and "CLOSE" in records[0]["reasons"]
    assert records[1]["reasons"] == ["FILE_CREATE"]


def test_parse_usn_records_respects_max():
    blob = struct.pack("<Q", 0) + _usn_v2(1, 1, 0, "a") * 5
    assert len(fswatch._parse_usn_records(blob, 2)) == 2


def test_parse_usn_records_stops_on_bad_length():
    blob = struct.pack("<Q", 0) + struct.pack("<I", 0)   # rec_len 0 -> stop
    assert fswatch._parse_usn_records(blob, 10) == []


def test_decode_reason_bits():
    bits = 0x1 | 0x2 | 0x80000000
    names = fswatch._decode_reason(bits)
    assert names == ["DATA_OVERWRITE", "DATA_EXTEND", "CLOSE"]

# ---------------------------------------------------------------- watcher session (real dir)


def test_start_rejects_missing_dir():
    with pytest.raises(NotFoundError):
        fswatch.start("P:\\__no_such_dir_fswatch__")


def test_watcher_real_roundtrip(tmp_path):
    snap = fswatch.start(str(tmp_path), subtree=False)
    assert snap["running"] is True
    assert snap["path"] == str(tmp_path)
    try:
        time.sleep(0.15)   # clear the thread-schedule slice before the read registers
        (tmp_path / "one.txt").write_text("1")
        (tmp_path / "one.txt").write_text("22")
        (tmp_path / "one.txt").rename(tmp_path / "two.txt")
        deadline = time.time() + 5
        while time.time() < deadline:
            rows = fswatch.events(0, 200)["events"]
            if any(e["action"] == "renamed" for e in rows):
                break
            time.sleep(0.1)
        rows = fswatch.events(0, 200)["events"]
        actions = [e["action"] for e in rows]
        assert "added" in actions and "modified" in actions
        renamed = [e for e in rows if e["action"] == "renamed"]
        assert renamed and renamed[-1]["old"] == "one.txt" and renamed[-1]["path"] == "two.txt"
        since_pull = fswatch.events(rows[-1]["seq"], 50)
        assert since_pull["events"] == []       # since-based polling saw nothing new
        assert since_pull["running"] is True
    finally:
        snap = fswatch.stop()
    assert snap["running"] is False
    assert fswatch.snapshot()["total"] > 0      # events stay readable after stop


def test_second_start_replaces_session(tmp_path):
    fswatch.start(str(tmp_path), subtree=False)
    try:
        snap = fswatch.start(str(tmp_path / "sub" if False else str(tmp_path)), subtree=True)
        assert snap["running"] is True and snap["subtree"] is True
    finally:
        fswatch.stop()
    assert fswatch.snapshot()["running"] is False


# ---------------------------------------------------------------- USN volume query


def test_volumes_enumeration_shape():
    vols = fswatch.volumes()
    assert isinstance(vols, list) and vols
    c = next((v for v in vols if v["letter"].upper().startswith("C")), None)
    assert c is not None
    assert set(c) == {"letter", "fs", "drive_type", "usn_capable"}


def test_usn_read_non_admin_restricted():
    if fswatch.is_admin():
        pytest.skip("running elevated: the restricted branch is not reachable")
    r = fswatch.usn_read("C:", 10)
    assert r["restricted"] is True and r["records"] == [] and r["letter"] == "C:"


def test_usn_read_admin_shape():
    if not fswatch.is_admin():
        pytest.skip("not elevated: the live USN branch needs an admin token")
    r = fswatch.usn_read("C:", 5)
    assert r["restricted"] is False
    assert set(r["journal"]) == {"id", "next_usn", "first_usn", "max_size", "alloc_delta"}
    assert len(r["records"]) <= 5
    for rec in r["records"]:
        assert set(rec) == {"file_id", "parent_id", "reason", "reasons", "attributes", "name"}


def test_usn_read_bad_volume_maps_neutral():
    if not fswatch.is_admin():
        pytest.skip("not elevated: volume open errors are admin-territory")
    with pytest.raises(MoslabError) as exc:
        fswatch.usn_read("Q:", 5)
    assert exc.value.code in {"not_found", "access_denied", "open_failed", "query_failed"}


def test_usn_read_fsctl_denied_maps_restricted(monkeypatch):
    """A non-admin token can reach the FSCTL on some setups: win32 5 must map
    to the restricted marker, not a raw DeviceIoControl failure."""
    monkeypatch.setattr(fswatch, "is_admin", lambda: True)
    monkeypatch.setattr(fswatch.kernel32, "CreateFileW", lambda *a: 0x1234)
    monkeypatch.setattr(fswatch.kernel32, "CloseHandle", lambda h: 1)

    def fake_ioctl(*a):
        ctypes.set_last_error(fswatch.ERROR_ACCESS_DENIED)
        return 0

    monkeypatch.setattr(fswatch.kernel32, "DeviceIoControl", fake_ioctl)
    r = fswatch.usn_read("C:", 5)
    assert r["restricted"] is True and r["records"] == [] and r["letter"] == "C:"


def test_usn_read_journal_inactive_classified(monkeypatch):
    monkeypatch.setattr(fswatch, "is_admin", lambda: True)
    monkeypatch.setattr(fswatch.kernel32, "CreateFileW", lambda *a: 0x4321)
    monkeypatch.setattr(fswatch.kernel32, "CloseHandle", lambda h: 1)

    def fake_ioctl(*a):
        ctypes.set_last_error(fswatch.ERROR_JOURNAL_NOT_ACTIVE)
        return 0

    monkeypatch.setattr(fswatch.kernel32, "DeviceIoControl", fake_ioctl)
    with pytest.raises(MoslabError) as exc:
        fswatch.usn_read("C:", 5)
    assert exc.value.code == "journal_inactive"
    assert exc.value.detail["win32"] == fswatch.ERROR_JOURNAL_NOT_ACTIVE


def test_usn_read_other_ioctl_error_passes_through(monkeypatch):
    monkeypatch.setattr(fswatch, "is_admin", lambda: True)
    monkeypatch.setattr(fswatch.kernel32, "CreateFileW", lambda *a: 0x5678)
    monkeypatch.setattr(fswatch.kernel32, "CloseHandle", lambda h: 1)

    def fake_ioctl(*a):
        ctypes.set_last_error(21)   # ERROR_NOT_READY: not a classified case
        return 0

    monkeypatch.setattr(fswatch.kernel32, "DeviceIoControl", fake_ioctl)
    with pytest.raises(MoslabError) as exc:
        fswatch.usn_read("C:", 5)
    assert exc.value.code == "query_failed" and exc.value.detail["win32"] == 21
