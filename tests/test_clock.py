# -*- coding: utf-8 -*-
"""Clocks & timers core tests (MOS 5.5). Cheap runs only: small sample counts."""

import pytest

from moslab.core import clock


def test_sources_structure():
    s = clock.sources()
    assert s["qpf_hz"] > 0
    assert s["qpc"] > 0
    assert s["tick64_ms"] > 0
    assert s["system_time_utc"].endswith("Z")
    s2 = clock.sources()
    assert s2["tick64_ms"] >= s["tick64_ms"]
    assert s2["qpc"] >= s["qpc"]
    # two independent sources agree on elapsed time within a generous bound
    assert abs(s["uptime_skew_seconds"]) < 86400


def test_resolution_bounds():
    r = clock.resolution()
    assert 0.4 <= r["current_ms"] <= 16.5
    # finest <= current <= coarsest
    assert r["min_ms"] <= r["current_ms"] + 0.001 <= r["max_ms"]
    assert 1 <= r["caps_min_ms"] <= 16
    assert r["caps_max_ms"] >= r["caps_min_ms"]


def test_sleep_experiment_shape():
    r = clock.sleep_experiment(count=20)
    assert r["requested_ms"] == 1 and r["period_ms"] is None
    assert len(r["samples_ms"]) == 20
    assert r["stats"]["count"] == 20
    # Sleep(1) never returns early by more than a rounding step
    assert r["stats"]["min_ms"] >= 0.9
    assert sum(b["count"] for b in r["histogram"]) == 20


def test_sleep_experiment_period_restore():
    before = clock.resolution()["current_ms"]
    r = clock.sleep_experiment(count=10, period_ms=1)
    assert r["period_ms"] == 1
    after = clock.resolution()["current_ms"]
    # the resolution bump must not leak past the run (finally restore)
    assert abs(before - after) < 1.0


def test_sleep_experiment_params():
    with pytest.raises(Exception):
        clock.sleep_experiment(count=5)
    with pytest.raises(Exception):
        clock.sleep_experiment(count=50, period_ms=0)


def test_timer_jitter_shape():
    r = clock.timer_jitter(interval_ms=10, count=10)
    for variant in ("normal", "high_res"):
        g = r[variant]
        assert len(g["samples_ms"]) == 10
        assert g["stats"]["min_ms"] > 0
        assert sum(b["count"] for b in g["histogram"]) == 10
    assert r["interval_ms"] == 10


def test_timer_jitter_params():
    with pytest.raises(Exception):
        clock.timer_jitter(interval_ms=1, count=10)
    with pytest.raises(Exception):
        clock.timer_jitter(interval_ms=10, count=5)
