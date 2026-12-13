# -*- coding: utf-8 -*-
"""Power management core tests (MOS 5.8). Read-only probes, cheap runs."""

from moslab.core import power


def test_status_shape():
    s = power.status()
    # AC: 0/1/255 decoded into None/bool
    assert s["ac_online"] is None or isinstance(s["ac_online"], bool)
    assert isinstance(s["battery_flag"], list)
    assert s["battery_percent"] is None or 0 <= s["battery_percent"] <= 100
    # unknown lifetimes come back as None, known ones as non-negative seconds
    assert s["battery_life_seconds"] is None or s["battery_life_seconds"] >= 0
    assert s["battery_full_life_seconds"] is None or s["battery_full_life_seconds"] >= 0


def test_capabilities_shape():
    c = power.capabilities()
    states = c["sleep_states"]
    # every S-state flag is a plain bool
    assert all(isinstance(v, bool) for v in states.values())
    # S5 (soft off) is always reported
    assert states["s5"] is True
    # wake state names come from the fixed SYSTEM_POWER_STATE vocabulary
    for v in c["wake_states"].values():
        assert v in {"unspecified", "s0", "s1", "s2", "s3", "s4", "s5", "off", "maximum"}


def test_timeouts_shape():
    r = power.timeouts()
    assert len(r["scheme_guid"]) == 32
    assert isinstance(r["scheme_name"], str) and r["scheme_name"]
    for group in (r["sleep"], r["display"]):
        for item in group:
            assert len(item["guid"]) == 32
            assert item["name"] is None or isinstance(item["name"], str)
            assert item["ac"] is None or item["ac"] >= 0
            assert item["dc"] is None or item["dc"] >= 0


def test_schemes_marks_active():
    r = power.schemes()
    assert r["count"] >= 1
    assert sum(1 for s in r["items"] if s["active"]) == 1
    for s in r["items"]:
        assert len(s["guid"]) == 32
