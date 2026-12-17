# -*- coding: utf-8 -*-
"""WER hang/crash archive tests (real Application channel, Windows only)."""

import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows event log")

from moslab.core.wer import archive  # noqa: E402


def test_archive_structure():
    """The archive returns valid rows, newest first, within the limit."""
    r = archive(60)
    assert set(r) == {"total", "capped", "limit", "items"}
    assert r["total"] <= 60 and r["limit"] == 60
    assert r["total"] > 0, "this machine's Application channel has WER records"
    for it in r["items"]:
        assert it["id"] in (1000, 1001, 1002, 1005)
        assert it["type"] in ("crash", "hang", "report") or it["type"].startswith("evt")
        assert it["ts"] and "T" in it["ts"]          # ISO SystemTime
        assert isinstance(it["detail"], dict)
    # newest first (reverse direction query)
    ts = [it["ts"] for it in r["items"]]
    assert ts == sorted(ts, reverse=True)


def test_archive_limit():
    """A small limit truncates honestly (capped flag) without errors."""
    r = archive(5)
    assert r["total"] <= 5
    if r["total"] == 5:
        assert r["capped"] is True
