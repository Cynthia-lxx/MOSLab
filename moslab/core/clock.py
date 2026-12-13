# -*- coding: utf-8 -*-
"""Clocks & timers lab core (MOS 5.5).

sources(): three clock sources read side by side — QueryPerformanceCounter
(QPC, boot-relative on Windows, 1/QPF resolution), GetTickCount64 (millisecond
tick since start) and the UTC system time. The uptime skew between the QPC and
tick sources is reported so the divergence of two independent sources is
visible.

resolution(): the system timer resolution triple via
ntdll!NtQueryTimerResolution (current / minimum / maximum, 100 ns units) plus
the multimedia timer caps (winmm!timeGetDevCaps). timeBeginPeriod changes
"current" globally.

sleep_experiment(count, period_ms): measure how long Sleep(1) actually takes,
sampled with QPC. With period_ms set, winmm!timeBeginPeriod raises the timer
resolution first and timeEndPeriod restores it in a finally block, so the
classic contrast (about 15.6 ms per Sleep(1) at the default resolution vs
about 1.5 ms at 1 ms) is measurable in one explicit run.

timer_jitter(interval_ms, count): waitable timers measured the same way — a
plain waitable timer versus CreateWaitableTimerExW with
CREATE_WAITABLE_TIMER_HIGH_RESOLUTION. Consecutive wake deltas show the jitter
distribution of soft timers (MOS 5.5.3).

Every ctypes call sets argtypes/restype (the 64-bit handle truncation lesson).
"""
from __future__ import annotations

import ctypes
import statistics
from ctypes import wintypes
from datetime import datetime, timezone

from moslab.core.errors import InvalidPathError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")
winmm = ctypes.WinDLL("winmm")

CREATE_WAITABLE_TIMER_HIGH_RESOLUTION = 0x00000002
INFINITE = 0xFFFFFFFF

kernel32.QueryPerformanceCounter.argtypes = (ctypes.POINTER(ctypes.c_longlong),)
kernel32.QueryPerformanceCounter.restype = ctypes.wintypes.BOOL
kernel32.QueryPerformanceFrequency.argtypes = (ctypes.POINTER(ctypes.c_longlong),)
kernel32.QueryPerformanceFrequency.restype = ctypes.wintypes.BOOL
kernel32.GetTickCount64.argtypes = ()
kernel32.GetTickCount64.restype = ctypes.c_ulonglong
kernel32.GetSystemTimeAsFileTime.argtypes = (ctypes.POINTER(ctypes.c_ulonglong),)
kernel32.GetSystemTimeAsFileTime.restype = None
kernel32.CreateWaitableTimerExW.argtypes = (
    wintypes.LPVOID, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD)
kernel32.CreateWaitableTimerExW.restype = wintypes.HANDLE
kernel32.SetWaitableTimer.argtypes = (
    wintypes.HANDLE, ctypes.POINTER(ctypes.c_longlong),
    ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL)
kernel32.SetWaitableTimer.restype = wintypes.BOOL
kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.Sleep.argtypes = (wintypes.DWORD,)
kernel32.Sleep.restype = None
ntdll.NtQueryTimerResolution.argtypes = (
    ctypes.POINTER(wintypes.ULONG), ctypes.POINTER(wintypes.ULONG),
    ctypes.POINTER(wintypes.ULONG))
ntdll.NtQueryTimerResolution.restype = ctypes.c_long


class _TIMECAPS(ctypes.Structure):
    _fields_ = [("wPeriodMin", wintypes.UINT), ("wPeriodMax", wintypes.UINT)]


winmm.timeGetDevCaps.argtypes = (ctypes.POINTER(_TIMECAPS), wintypes.UINT)
winmm.timeGetDevCaps.restype = ctypes.c_uint
winmm.timeBeginPeriod.argtypes = (wintypes.UINT,)
winmm.timeBeginPeriod.restype = ctypes.c_uint
winmm.timeEndPeriod.argtypes = (wintypes.UINT,)
winmm.timeEndPeriod.restype = ctypes.c_uint


def _qpc() -> int:
    v = ctypes.c_longlong()
    kernel32.QueryPerformanceCounter(ctypes.byref(v))
    return v.value


def _qpc_ms() -> float:
    return _qpc() / _qpf() * 1000.0


def _qpf() -> int:
    v = ctypes.c_longlong()
    kernel32.QueryPerformanceFrequency(ctypes.byref(v))
    return v.value


def _stats(samples: list[float]) -> dict:
    ordered = sorted(samples)
    n = len(ordered)
    return {
        "count": n,
        "min_ms": round(ordered[0], 3),
        "mean_ms": round(statistics.fmean(ordered), 3),
        "median_ms": round(statistics.median(ordered), 3),
        "p95_ms": round(ordered[min(n - 1, int(n * 0.95))], 3),
        "max_ms": round(ordered[-1], 3),
    }


def _histogram(samples: list[float], bucket_ms: float = 0.5) -> list[dict]:
    buckets: dict[int, int] = {}
    for s in samples:
        buckets[int(s / bucket_ms)] = buckets.get(int(s / bucket_ms), 0) + 1
    # trim empty buckets on both ends: zero rows outside the observed range
    # carry no information and just stretch the chart
    top = max(buckets) + 1
    low = 0
    while top > low + 1 and buckets.get(top - 1, 0) == 0:
        top -= 1
    while low < top - 1 and buckets.get(low, 0) == 0:
        low += 1
    return [{"lt_ms": round((b + 1) * bucket_ms, 1), "count": buckets.get(b, 0)}
            for b in range(low, top)]


# ---------------------------------------------------------------- sources

def sources() -> dict:
    qpf = _qpf()
    qpc = _qpc()
    tick64 = kernel32.GetTickCount64()
    ft = ctypes.c_ulonglong()
    kernel32.GetSystemTimeAsFileTime(ctypes.byref(ft))
    # FILETIME -> ISO 8601 UTC (100 ns units since 1601-01-01)
    utc = datetime.fromtimestamp((ft.value - 116444736000000000) / 10_000_000, tz=timezone.utc)
    qpc_uptime = qpc / qpf
    tick_uptime = tick64 / 1000.0
    return {
        "qpc": qpc,
        "qpf_hz": qpf,
        "qpc_resolution_ns": round(1e9 / qpf, 1),
        "qpc_uptime_seconds": round(qpc_uptime, 3),
        "tick64_ms": tick64,
        "tick_uptime_seconds": round(tick_uptime, 3),
        "uptime_skew_seconds": round(qpc_uptime - tick_uptime, 3),
        "system_time_utc": utc.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


# ---------------------------------------------------------------- resolution

def resolution() -> dict:
    # NtQueryTimerResolution's first output is the COARSEST period (worst
    # resolution, typically 15.625 ms) and the second one the FINEST (0.5 ms
    # on most machines); both are 100 ns units.
    coarsest, finest, cur = wintypes.ULONG(), wintypes.ULONG(), wintypes.ULONG()
    st = ntdll.NtQueryTimerResolution(ctypes.byref(coarsest), ctypes.byref(finest), ctypes.byref(cur))
    if st != 0:
        from moslab.core.errors import MoslabError
        raise MoslabError("timer_res_failed", f"NtQueryTimerResolution failed (NTSTATUS 0x{st & 0xFFFFFFFF:08X})")
    caps = _TIMECAPS()
    if winmm.timeGetDevCaps(ctypes.byref(caps), ctypes.sizeof(caps)) != 0:
        caps.wPeriodMin, caps.wPeriodMax = 1, 65535
    return {
        "current_ms": round(cur.value / 10_000, 3),
        "min_ms": round(finest.value / 10_000, 3),
        "max_ms": round(coarsest.value / 10_000, 3),
        "caps_min_ms": caps.wPeriodMin,
        "caps_max_ms": caps.wPeriodMax,
    }


# ---------------------------------------------------------------- sleep experiment

def sleep_experiment(count: int = 200, period_ms: int | None = None) -> dict:
    if not 10 <= count <= 2000:
        raise InvalidPathError("count must be 10-2000")
    if period_ms is not None and not 1 <= period_ms <= 15:
        raise InvalidPathError("period_ms must be 1-15")
    # timeBeginPeriod is global: raise the resolution, measure, restore in
    # finally so the system-wide effect never leaks past the run.
    applied = 0
    if period_ms is not None:
        applied = winmm.timeBeginPeriod(period_ms)
    try:
        samples = []
        for _ in range(count):
            t0 = _qpc_ms()
            kernel32.Sleep(1)
            samples.append(_qpc_ms() - t0)
    finally:
        if period_ms is not None and applied == 0:
            winmm.timeEndPeriod(period_ms)
    return {
        "requested_ms": 1,
        "period_ms": period_ms,
        "count": count,
        "samples_ms": [round(s, 3) for s in samples],
        "stats": _stats(samples),
        "histogram": _histogram(samples),
    }


# ---------------------------------------------------------------- timer jitter

def timer_jitter(interval_ms: int = 10, count: int = 50) -> dict:
    if not 2 <= interval_ms <= 200:
        raise InvalidPathError("interval_ms must be 2-200")
    if not 10 <= count <= 500:
        raise InvalidPathError("count must be 10-500")

    def run(high_res: bool) -> list[float]:
        flags = CREATE_WAITABLE_TIMER_HIGH_RESOLUTION if high_res else 0
        h = kernel32.CreateWaitableTimerExW(None, None, flags, 0x1F0003)  # TIMER_ALL_ACCESS
        if not h:
            from moslab.core.errors import MoslabError
            raise MoslabError("timer_create_failed",
                              f"CreateWaitableTimerExW failed (err {ctypes.get_last_error()})")
        try:
            deltas = []
            due = ctypes.c_longlong(-interval_ms * 10_000)  # negative = relative, 100 ns units
            last = _qpc_ms()
            for _ in range(count):
                if not kernel32.SetWaitableTimer(h, ctypes.byref(due), 0, None, None, False):
                    from moslab.core.errors import MoslabError
                    raise MoslabError("timer_set_failed",
                                      f"SetWaitableTimer failed (err {ctypes.get_last_error()})")
                kernel32.WaitForSingleObject(h, INFINITE)
                now = _qpc_ms()
                deltas.append(now - last)
                last = now
            return deltas
        finally:
            kernel32.CloseHandle(h)

    normal = run(False)
    high = run(True)
    return {
        "interval_ms": interval_ms,
        "count": count,
        "normal": {"samples_ms": [round(s, 3) for s in normal],
                   "stats": _stats(normal), "histogram": _histogram(normal)},
        "high_res": {"samples_ms": [round(s, 3) for s in high],
                     "stats": _stats(high), "histogram": _histogram(high)},
    }
