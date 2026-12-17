"""netinfo/wininfo tests (plan-refs R3): connection tables + window enumeration.

The connection case anchors a real listener owned by the test process, so pid
attribution is deterministic. Window cases assert the enumeration surface.
"""

import socket

from moslab.core.netinfo import connections
from moslab.core.wininfo import windows


def test_connections_listener_attribution():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    try:
        c = connections()
        assert c["total"] > 0
        mine = [r for r in c["items"]
                if r["pid"] == _self_pid() and r["local"].endswith(f":{port}")]
        assert mine, f"own listener on {port} not found in {c['total']} rows"
        row = mine[0]
        assert row["proto"] == "TCP"
        assert row["state"] == "LISTEN"
        assert row["local"].startswith("127.0.0.1:")
        assert row["name"], "own pid must resolve a process name"
    finally:
        srv.close()


def test_connections_shape():
    c = connections()
    protos = {r["proto"] for r in c["items"]}
    assert protos <= {"TCP", "TCP6", "UDP", "UDP6"}
    assert {"TCP", "UDP"} <= protos           # any Windows box has v4 listeners
    for r in c["items"]:
        assert r["pid"] >= 0          # pid 0 = TIME_WAIT rows without an owner
        assert ":" in r["local"]
    states = {r["state"] for r in c["items"] if r["proto"].startswith("TCP")}
    assert "LISTEN" in states


def test_windows_surface():
    w = windows()
    assert w["total"] > 0
    for x in w["items"]:
        assert x["hwnd"].startswith("0x")
        assert x["pid"] > 0
        assert x["tid"] > 0
        assert x["style"].startswith("0x")
        assert isinstance(x["hung"], bool)   # IsHungAppWindow responsiveness
    vis = [x for x in w["items"] if x["visible"] and x["title"]]
    assert vis, "an interactive session always has visible titled windows"
    assert all(x["rect"] for x in vis)
    assert all(x["rect"]["w"] >= 0 and x["rect"]["h"] >= 0 for x in vis)


def _self_pid():
    import os
    return os.getpid()
