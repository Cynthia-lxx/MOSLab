# -*- coding: utf-8 -*-
"""Memory Management / wsview: page-level working-set inspection (read-only).

Data source ladder (compute discipline: quick layer auto, deep scan explicit):
- Quick layer  `overview()`: one QueryWorkingSet call returns the whole working
  set list (page frame + share count + shared bit) in milliseconds; aggregates
  only, no per-page payload crosses the API.
- Deep layer   `scan()`: explicit user trigger. Extends the quick layer with a
  chunked QueryWorkingSetEx pass (per-page Valid / Win32Protection / Locked /
  LargePage / Bad), then attributes every working-set page to its region
  (VirtualQueryEx walk) and module (AllocationBase -> module map). All
  aggregation happens here; the API returns only the aggregated rows.
- `scan()` results are cached per pid in memory; refresh=True forces recompute.

Semantics notes (verified against the documented PSAPI_WORKING_SET_EX_BLOCK
layout, Win8+ form): bit 0 Valid; bits 1-3 ShareCount (max 7); bits 4-14
Win32Protection (native PAGE_* space); bit 15 Shared; bit 22 Locked;
bit 23 LargePage; bit 31 Bad. Pages listed in the working set with Valid==0
are transition pages (mapped out, contents on the backing store / pending
writeback) — there is no separate Transition bit.

Read-only boundary: OpenProcess(QUERY_LIMITED | VM_READ) only; QueryWorkingSet
/ QueryWorkingSetEx / VirtualQueryEx are pure queries. No write primitives.
"""
from __future__ import annotations

import bisect
import ctypes
import ctypes.wintypes as wt
import os
import time

from moslab.core import addrspace
from moslab.core.errors import MoslabError

psapi = ctypes.WinDLL("psapi", use_last_error=True)

PAGE_SIZE = 4096
EX_CHUNK = 16384          # pages per QueryWorkingSetEx batch (16 * 16 KiB buffer)
MAX_WS_ENTRIES = 4 * 1024 * 1024   # hard cap on working-set list growth (32 MB buffer)

# QueryWorkingSet block (non-EX): 5-bit protection | 3-bit share count |
# 1-bit shared | 3-bit reserved | page frame number in the remaining bits.
_NON_EX_PROT_MASK = 0x1F
_NON_EX_SHARE_MASK = 0x7

_REGION_WALK_MAX = 0x7FFFFFFEFFFF   # same user-space cap as addrspace


class _WSEntryEx(ctypes.Structure):
    """PSAPI_WORKING_SET_EX_INFORMATION: VirtualAddress (in) + Flags (out)."""
    _fields_ = [("VirtualAddress", ctypes.c_void_p), ("Flags", ctypes.c_size_t)]


# ---- working set list (quick layer) ------------------------------------------

def _query_ws_list(h: int) -> list[int]:
    """Whole working-set list as raw block flags, one entry per listed page.

    Raises MoslabError("ws_query_failed") if the list cannot be read after
    bounded buffer growth.
    """
    n = 4096
    while n <= MAX_WS_ENTRIES:
        buf = (ctypes.c_size_t * (n + 1))()   # header (count) + n blocks
        if psapi.QueryWorkingSet(h, buf, ctypes.sizeof(buf)):
            count = buf[0]
            if not 0 < count <= n:
                raise MoslabError("ws_query_failed", f"Working set list count abnormal ({count})")
            return [buf[i + 1] for i in range(count)]
        n *= 2   # too small: grow and retry (no needed-size return on this API)
    raise MoslabError("ws_query_failed", "Working set list read failed (buffer cap reached)")


def _ws_ex_flags(h: int, addrs: list[int]) -> list[int]:
    """Chunked QueryWorkingSetEx: one Flags value per input address, same order.

    A failed chunk yields 0 flags for its span (unknown) instead of failing the
    whole scan — per-page data loss is preferable to losing the aggregation.
    """
    out = [0] * len(addrs)
    for start in range(0, len(addrs), EX_CHUNK):
        chunk = addrs[start:start + EX_CHUNK]
        arr = (_WSEntryEx * len(chunk))()
        for i, a in enumerate(chunk):
            arr[i].VirtualAddress = ctypes.c_void_p(a)
        if psapi.QueryWorkingSetEx(h, arr, ctypes.sizeof(arr)):
            for i in range(len(chunk)):
                out[start + i] = arr[i].Flags
    return out


def _proc_name(pid: int) -> str:
    h = addrspace._open(pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if addrspace.k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
        return ""
    finally:
        addrspace._close(h)


def _hist_in(d: dict, key: int) -> None:
    d[key] = d.get(key, 0) + 1


def _quick_rows(h: int) -> dict:
    """Aggregate the raw working-set list (no EX pass): totals + share histogram."""
    blocks = _query_ws_list(h)
    pages = len(blocks)
    resident = transition = shared = private = 0
    share_hist: dict[int, int] = {}
    for flags in blocks:
        share_count = (flags >> 5) & _NON_EX_SHARE_MASK
        is_shared = (flags >> 8) & 1
        if is_shared:
            shared += 1
        else:
            private += 1
        _hist_in(share_hist, share_count)
    return {
        "pages": pages,
        "resident": pages,           # quick layer cannot split resident/transition
        "transition": None,
        "shared": shared,
        "private": private,
        "locked": None,              # EX-only facts: absent, not zero
        "large": None,
        "share_hist": {str(k): v for k, v in sorted(share_hist.items())},
        "raw": blocks,               # consumed by scan(), stripped before returning
    }


def _proc_header(pid: int) -> dict:
    name = _proc_name(pid)
    return {"pid": pid, "name": name or "(access denied)", "self": pid == os.getpid()}


def overview(pid: int) -> dict:
    """Quick layer: open + one QueryWorkingSet, aggregates only. Millisecond-scale.
    QueryWorkingSet/QueryWorkingSetEx require PROCESS_QUERY_INFORMATION (full);
    QUERY_LIMITED alone is rejected with ERROR_ACCESS_DENIED (verified empirically)."""
    h = addrspace._open(pid, addrspace.PROCESS_QUERY_INFORMATION | addrspace.PROCESS_VM_READ)
    if not h:
        raise MoslabError("ws_open_failed", f"Process {pid} cannot be opened for read")
    try:
        q = _quick_rows(h)
        q.pop("raw", None)
        out = _proc_header(pid)
        out.update(q)
        out["ws_bytes_h"] = addrspace._human(q["pages"] * PAGE_SIZE)
        return out
    finally:
        addrspace._close(h)


# ---- deep scan (explicit trigger) --------------------------------------------

_scan_cache: dict[int, dict] = {}


def _empty_agg() -> dict:
    return {"pages": 0, "resident": 0, "transition": 0, "shared": 0, "private": 0,
            "locked": 0, "large": 0}


def _agg_page(agg: dict, valid: int, is_shared: bool, locked: int, large: int) -> None:
    agg["pages"] += 1
    if valid:
        agg["resident"] += 1
        if is_shared:
            agg["shared"] += 1
        else:
            agg["private"] += 1
    else:
        agg["transition"] += 1
    if locked:
        agg["locked"] += 1
    if large:
        agg["large"] += 1


def _scan_uncached(pid: int) -> dict:
    h = addrspace._open(pid, addrspace.PROCESS_QUERY_INFORMATION | addrspace.PROCESS_VM_READ)
    if not h:
        raise MoslabError("ws_open_failed", f"Process {pid} cannot be opened for read")
    try:
        blocks = _query_ws_list(h)
        # page VAs in list order (page-frame -> VA via <<12; 4KB granularity regardless of large pages)
        addrs = [(flags >> 12) << 12 for flags in blocks]
        ex = _ws_ex_flags(h, addrs)

        # Region walk: committed regions only, ascending (VirtualQueryEx walk order)
        regions: list[dict] = []
        region_bases: list[int] = []
        for mbi in addrspace._walk_regions(h, _REGION_WALK_MAX):
            if mbi.State != addrspace.MEM_COMMIT:
                continue
            base = mbi.BaseAddress or 0
            region_bases.append(base)
            regions.append({
                "base": base,
                "size": mbi.RegionSize,
                "alloc": mbi.AllocationBase or 0,
                "type": addrspace._TYPE_NAME.get(mbi.Type, "-"),
                "protect": addrspace._protect_name(mbi.Protect),
            })
        mods = addrspace._module_map(h)   # alloc_base -> {name, path, size}

        totals = _empty_agg()
        share_hist: dict[int, int] = {}
        protect_hist: dict[str, int] = {}
        region_aggs: dict[int, dict] = {}    # region idx -> agg
        module_aggs: dict[int, dict] = {}    # alloc_base -> agg (+ share_hist)
        unattributed = 0
        for flags, ex_flags in zip(blocks, ex):
            va = (flags >> 12) << 12
            valid = ex_flags & 1
            share_count = (ex_flags >> 1) & 0x7
            is_shared = bool((ex_flags >> 15) & 1)
            locked = (ex_flags >> 22) & 1
            large = (ex_flags >> 23) & 1
            _agg_page(totals, valid, is_shared, locked, large)
            if valid:
                _hist_in(share_hist, share_count)
                pname = addrspace._protect_name((ex_flags >> 4) & 0x7FF)
                _hist_in(protect_hist, pname)
            # attribute: bisect over ascending region bases
            idx = bisect.bisect_right(region_bases, va) - 1
            region = regions[idx] if idx >= 0 and va < regions[idx]["base"] + regions[idx]["size"] else None
            if region is None:
                unattributed += 1
                continue
            ridx = idx   # idx is already the region index
            agg = region_aggs.setdefault(ridx, _empty_agg())
            _agg_page(agg, valid, is_shared, locked, large)
            mod = mods.get(region["alloc"])
            if mod:
                mkey = region["alloc"]
                magg = module_aggs.setdefault(mkey, {**_empty_agg(), "share_hist": {}, "protect_hist": {}})
                _agg_page(magg, valid, is_shared, locked, large)
                if valid:
                    _hist_in(magg["share_hist"], share_count)
                    _hist_in(magg["protect_hist"], pname)

        # region rows: only regions holding at least one working-set page, pages desc
        region_rows = []
        for ridx, agg in region_aggs.items():
            region = regions[ridx]
            mod = mods.get(region["alloc"])
            region_rows.append({
                "base": f"0x{region['base']:012X}",
                "size": region["size"],
                "size_h": addrspace._human(region["size"]),
                "type": region["type"],
                "protect": region["protect"],
                "module": mod["name"] if mod else "",
                **{k: v for k, v in agg.items()},
            })
        region_rows.sort(key=lambda r: -r["pages"])

        module_rows = []
        for alloc, magg in module_aggs.items():
            mod = mods[alloc]
            module_rows.append({
                "name": mod["name"],
                "path": mod["path"],
                "base": f"0x{alloc:012X}",
                **{k: v for k, v in magg.items() if k not in ("share_hist", "protect_hist")},
                "share_hist": {str(k): v for k, v in sorted(magg["share_hist"].items())},
                "protect_hist": {k: v for k, v in sorted(magg["protect_hist"].items(), key=lambda kv: -kv[1])},
            })
        module_rows.sort(key=lambda r: -r["pages"])

        out = _proc_header(pid)
        out.update({
            "ts": int(time.time()),
            "totals": {k: v for k, v in totals.items()},
            "shared": totals["shared"],
            "private": totals["private"],
            "resident": totals["resident"],
            "transition": totals["transition"],
            "share_hist": {str(k): v for k, v in sorted(share_hist.items())},
            "protect_hist": {k: v for k, v in sorted(protect_hist.items(), key=lambda kv: -kv[1])},
            "ws_bytes_h": addrspace._human(totals["pages"] * PAGE_SIZE),
            "modules": module_rows,
            "regions": region_rows,
            "unattributed": unattributed,
        })
        return out
    finally:
        addrspace._close(h)


def scan(pid: int, refresh: bool = False) -> dict:
    """Deep layer (explicit trigger): EX flags + region/module attribution.

    Cached per pid; refresh=True recomputes. Returns aggregates only.
    """
    if not refresh:
        cached = _scan_cache.get(pid)
        if cached:
            return cached
    result = _scan_uncached(pid)
    _scan_cache[pid] = result
    return result


def scan_cached(pid: int) -> dict | None:
    return _scan_cache.get(pid)
