# -*- coding: utf-8 -*-
"""Pool-tag observatory (the pool tags page backend).

Full per-tag enumeration via NtQuerySystemInformation(SystemPoolTagInformation)
— the read-only face of the NotMyFault leak route: nothing is injected here,
only observed. Entry parsing is shared with core.crashdump (heuristic header
detection for the 26H1 8-byte preamble, x64 stride-40 entries).

A baseline snapshot can be pinned in-process; status() then reports per-tag
deltas against it, which is the comparison loop the Crash Lab leak run feeds
(start a leak in Crash Lab, set a baseline before, watch the delta grow).
Snapshots are memory-only state in a single-user local tool — no polling
path, every refresh is an explicit front-end request.
"""
from __future__ import annotations

import datetime as _dt
from typing import Any

from moslab.core import crashdump
from moslab.core.errors import MoslabError

FIELDS = ("tag", "paged_allocs", "paged_frees", "paged_used",
          "nonpaged_allocs", "nonpaged_frees", "nonpaged_used")

# in-process baseline (None = no baseline pinned)
_baseline: list[dict[str, Any]] | None = None
_baseline_time: str | None = None


def _now_iso() -> str:
    return _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _full_rows() -> list[dict[str, Any]]:
    """All tags, every counter field, sorted by total used (desc)."""
    import ctypes
    import ctypes.wintypes as wt

    SIZE = 1 << 20
    buf = ctypes.create_string_buffer(SIZE)
    ret = wt.ULONG(0)
    rc = crashdump.ntdll.NtQuerySystemInformation(
        crashdump.SystemPoolTagInformation, buf, SIZE, ctypes.byref(ret))
    if rc != 0:
        raise MoslabError("pool_query_failed", f"status 0x{rc:08x}",
                          {"status": rc})
    rows = crashdump._parse_pool_tags(buf.raw[:ret.value])
    rows.sort(key=lambda r: -(r["paged_used"] + r["nonpaged_used"]))
    return rows


def delta(base: list[dict[str, Any]], now: list[dict[str, Any]]) -> dict[str, dict[str, int]]:
    """Per-tag field deltas keyed by tag; tags only in one side get signed
    values against a zero row (new tags show growth, gone tags show release)."""
    out: dict[str, dict[str, int]] = {}
    by_tag = {r["tag"]: r for r in base}
    for r in now:
        b = by_tag.pop(r["tag"], None)
        d: dict[str, int] = {}
        for f in FIELDS[1:]:
            d[f] = r[f] - (b[f] if b else 0)
        out[r["tag"]] = d
    for tag, b in by_tag.items():          # released since the baseline
        out[tag] = {f: -b[f] for f in FIELDS[1:]}
    return out


def set_baseline() -> dict[str, Any]:
    global _baseline, _baseline_time
    rows = _full_rows()
    _baseline = rows
    _baseline_time = _now_iso()
    return {"count": len(rows), "time": _baseline_time}


def clear_baseline() -> dict[str, Any]:
    global _baseline, _baseline_time
    had = _baseline is not None
    _baseline = None
    _baseline_time = None
    return {"cleared": had}


def status() -> dict[str, Any]:
    rows = _full_rows()
    out: dict[str, Any] = {
        "time": _now_iso(),
        "count": len(rows),
        "paged_total": sum(r["paged_used"] for r in rows),
        "nonpaged_total": sum(r["nonpaged_used"] for r in rows),
        "rows": rows,
        "baseline": None,
        "delta": None,
    }
    if _baseline is not None:
        out["baseline"] = {"time": _baseline_time, "count": len(_baseline)}
        out["delta"] = delta(_baseline, rows)
    return out
