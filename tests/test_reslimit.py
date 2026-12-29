# -*- coding: utf-8 -*-
"""reslimit (resource-exhaustion lab) tests.

Validation paths are exercised with zero real allocation; the few real
runs use tiny params (3-5 objects) and are killed immediately, so no
vector ever reaches a pressure level that could destabilize the box.
"""
from __future__ import annotations

import time

import pytest

from moslab.core import reslimit
from moslab.core.errors import MoslabError


def test_reslimit_rejects_unknown_vector():
    with pytest.raises(MoslabError) as ei:
        reslimit.start("nope", {}, elevated=False)
    assert ei.value.code == "bad_vector"


def test_reslimit_over_cap_needs_confirm():
    """Beyond the demo cap the start is refused only until the user
    confirms (cap_exceeded); nothing is hard-blocked."""
    with pytest.raises(MoslabError) as ei:
        reslimit.start("commit_touch", {"count": 100, "chunk_mb": 512}, elevated=False)
    assert ei.value.code == "cap_exceeded"
    assert ei.value.detail["kind"] == "total_mb"
    with pytest.raises(MoslabError) as ei:
        reslimit.start("handles", {"count": 999999}, elevated=False)
    assert ei.value.code == "cap_exceeded"
    with pytest.raises(MoslabError) as ei:
        reslimit.start("threads", {"count": 10, "size": 32768}, elevated=False)
    assert ei.value.code == "cap_exceeded"
    assert ei.value.detail["kind"] == "stack_kb"


def test_reslimit_confirm_breaks_the_line(monkeypatch):
    """Over-cap + confirm=true passes validation and would spawn; the
    spawn itself is faked so no real allocation ever happens."""
    class FakeProc:
        pid = 1
        stdout = None

        def poll(self):
            return 0

    monkeypatch.setattr(reslimit.subprocess, "Popen", lambda *a, **k: FakeProc())
    run = reslimit.start("commit_touch", {"count": 100, "chunk_mb": 512},
                         elevated=False, confirm=True)
    assert run["params"]["chunk_mb"] == 512
    reslimit.stop(run["id"])


def test_reslimit_rejects_senseless_params():
    """Only garbage ranges are hard-rejected (validation, not caps)."""
    with pytest.raises(MoslabError) as ei:
        reslimit.start("commit_touch", {"count": 10**9}, elevated=False)
    assert ei.value.code == "bad_params"
    with pytest.raises(MoslabError) as ei:
        reslimit.start("threads", {"count": 10, "size": 10**9}, elevated=False)
    assert ei.value.code == "bad_params"


def test_reslimit_admin_vectors_gated():
    for vec in ("awe", "largepages"):
        with pytest.raises(MoslabError) as ei:
            reslimit.start(vec, {"count": 1, "chunk_mb": 1}, elevated=False)
        assert ei.value.code == "not_elevated"


def test_reslimit_status_shape():
    s = reslimit.status()
    assert set(s["vectors"]) >= {"commit_touch", "handles", "gdi", "threads", "procs"}
    assert "commit_total" in s["memory"]
    assert isinstance(s["runs"], list)


@pytest.mark.parametrize("vector,params", [
    ("handles", {"count": 3}),
    ("gdi", {"count": 3}),
    ("threads", {"count": 3, "size": 64}),
    ("userobj", {"count": 3}),
    ("deskheap", {"count": 3}),
    ("commit_touch", {"count": 2, "chunk_mb": 1}),
])
def test_reslimit_tiny_real_runs(vector, params):
    """Real child runs at trivial sizes: the BOOK protocol must report the
    requested count and stop must release the worker."""
    run = reslimit.start(vector, params, elevated=False)
    rid = run["id"]
    deadline = time.time() + 15
    state = run
    while time.time() < deadline:
        state = [x for x in reslimit.status()["runs"] if x["id"] == rid][0]
        if state["done"] or state["error"]:
            break
        time.sleep(0.1)
    assert state["count"] >= params.get("count", 1), state
    assert not state["error"], state
    reslimit.stop(rid)


def test_reslimit_procs_tiny_run():
    run = reslimit.start("procs", {"count": 3}, elevated=False)
    rid = run["id"]
    deadline = time.time() + 15
    state = run
    while time.time() < deadline:
        state = [x for x in reslimit.status()["runs"] if x["id"] == rid][0]
        if state["count"] >= 3:
            break
        time.sleep(0.1)
    assert state["count"] >= 3
    reslimit.stop(rid)
    for _ in range(50):
        state = [x for x in reslimit.status()["runs"] if x["id"] == rid][0]
        if state["done"]:
            break
        time.sleep(0.1)
    assert state["done"] and state["count"] == 0


def test_reslimit_stop_missing_run():
    with pytest.raises(MoslabError) as ei:
        reslimit.stop("no-such-id")
    assert ei.value.code == "bad_run"
