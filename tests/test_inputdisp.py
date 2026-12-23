# -*- coding: utf-8 -*-
"""Input & display core tests (MOS 5.6 + 5.7). Cheap runs only: one raw input
session round-trip with a small injected move (cursor restored), system
enumerations. Run from an interactive session; raw input needs a desktop."""

import ctypes
import time
from ctypes import wintypes

import pytest

from moslab.core import inputdisp
from moslab.core.errors import MoslabError


def test_hid_structure():
    r = inputdisp.hid()
    assert len(r["devices"]) >= 1
    types = {d["type"] for d in r["devices"]}
    assert types & {"mouse", "keyboard"}   # the raw input list always has a keyboard
    assert isinstance(r["layouts"], list)
    assert r["active_layout"]
    assert r["mouse_buttons"] >= 1


def test_monitors_structure():
    r = inputdisp.monitors()
    assert r["count"] >= 1
    primary = next(m for m in r["items"] if m["primary"])
    assert primary["width"] > 0 and primary["height"] > 0
    assert primary["modes"]   # at least one resolution x refresh combo
    if "current" in primary:
        assert primary["current"]["w"] >= primary["width"] * 0.99


def test_rdp_structure():
    r = inputdisp.rdp()
    assert isinstance(r["remote"], bool)
    assert len(r["sessions"]) >= 1
    states = {s["state"] for s in r["sessions"]}
    assert "active" in states   # the console session of the running user


def _send_move(dx: int, dy: int) -> None:
    class _MI(ctypes.Structure):
        _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                    ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.POINTER(wintypes.ULONG))]

    class _U(ctypes.Union):
        _fields_ = [("mi", _MI)]

    class _INP(ctypes.Structure):
        _anonymous_ = ("u",)
        _fields_ = [("type", wintypes.DWORD), ("u", _U)]

    inp = _INP()
    inp.type = 0
    inp.mi = _MI(dx, dy, 0, 0x0001, 0, None)   # MOUSEEVENTF_MOVE
    assert ctypes.windll.user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_INP)) == 1


def test_raw_session_roundtrip():
    pt = wintypes.POINT()
    ctypes.windll.user32.GetCursorPos(ctypes.byref(pt))
    try:
        st = inputdisp.raw_start()
        assert st["running"] is True
        time.sleep(0.2)
        _send_move(12, 0)
        _send_move(-12, 0)
        time.sleep(0.4)
        ev = inputdisp.raw_events(since=0, limit=100)
        moves = [e for e in ev["events"] if e["kind"] == "mouse_move"]
        assert len(moves) >= 2
        seqs = [e["seq"] for e in ev["events"]]
        assert seqs == sorted(seqs)   # monotonic
        assert any(e["dx"] == 12 for e in moves)
        # resume: events since the last seq are exactly the new ones
        ev2 = inputdisp.raw_events(since=ev["last_seq"], limit=100)
        assert ev2["events"] == [] or all(e["seq"] > ev["last_seq"] for e in ev2["events"])
    finally:
        inputdisp.raw_stop()
        ctypes.windll.user32.SetCursorPos(pt.x, pt.y)
    assert inputdisp.raw_state()["running"] is False
    # a second cycle works (window class re-registration path)
    inputdisp.raw_start()
    _send_move(5, 0)
    time.sleep(0.3)
    assert inputdisp.raw_state()["running"] is True
    inputdisp.raw_stop()
    assert inputdisp.raw_state()["running"] is False


def test_inject_move_roundtrip():
    pt = wintypes.POINT()
    ctypes.windll.user32.GetCursorPos(ctypes.byref(pt))
    inputdisp.raw_start()
    try:
        time.sleep(0.2)
        before = inputdisp.raw_state()["seq"]
        r = inputdisp.inject_move()
        assert r["injected"] == 2 and r["kind"] == "move"
        time.sleep(0.4)
        ev = inputdisp.raw_events(since=before, limit=100)
        moves = [e for e in ev["events"] if e["kind"] == "mouse_move"]
        assert any(e["dx"] == 1 and e["dy"] == 0 for e in moves)
        assert any(e["dx"] == -1 and e["dy"] == 0 for e in moves)
    finally:
        inputdisp.raw_stop()
        ctypes.windll.user32.SetCursorPos(pt.x, pt.y)


def test_inject_key():
    r = inputdisp.inject_key()
    assert r["injected"] == 2 and r["vkey"] == "0x7E" and r["kind"] == "key"
    with pytest.raises(MoslabError):
        inputdisp.inject_key(0x00)
    with pytest.raises(MoslabError):
        inputdisp.inject_key(0x1FF)


def test_raw_events_params():
    # limit is clamped into range, a bogus value must not crash
    r = inputdisp.raw_events(since=0, limit=0)
    assert r["last_seq"] >= 0 and isinstance(r["events"], list)
    assert len(r["events"]) <= 1   # clamped to a single event at most
    r2 = inputdisp.raw_events(since=0, limit=100000)
    assert r2["last_seq"] >= 0 and len(r2["events"]) <= 1000
