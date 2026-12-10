# -*- coding: utf-8 -*-
"""Boot phase timing (bootlog): timing starts the moment this module is
imported; mark() records per-phase durations at each initialization point,
and snapshot() is consumed by /api/boot and the boot progress UI.

Design:
- Marking is zero-cost (append + two time calls), so it can be sprinkled
  across module imports and create_app steps;
- Phase names are stable (frontend/boot window renders entries by name);
- finish() is called in the app startup event; snapshot()'s done means the
  backend is ready.
"""
from __future__ import annotations

import time

_epoch = time.time()
_monotonic0 = time.monotonic()
_phases: list[dict] = []
_expected: int | None = None   # declared phase total (predictable progress denominators)
_done = False


def expect(n: int) -> None:
    """Declare the total number of phases this boot will produce; consumers turn
    the mark count into real progress (count / expected) instead of guessing."""
    global _expected
    _expected = n


def mark(name: str) -> None:
    """Record a phase completion point: dur = since previous mark, total = since process start."""
    now = time.monotonic()
    prev = _phases[-1]["_mono"] if _phases else _monotonic0
    _phases.append({
        "name": name,
        "ms": round((now - prev) * 1000, 1),
        "total": round((now - _monotonic0) * 1000, 1),
        "_mono": now,
    })


def finish() -> None:
    global _done
    mark("Backend ready")
    _done = True


def snapshot() -> dict:
    return {
        "startedAt": _epoch,
        "done": _done,
        "expected": _expected,
        "phases": [{k: p[k] for k in ("name", "ms", "total")} for p in _phases],
        "totalMs": _phases[-1]["total"] if _phases else 0.0,
    }
