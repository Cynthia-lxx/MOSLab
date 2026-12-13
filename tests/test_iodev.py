# -*- coding: utf-8 -*-
"""Devices & drivers core tests (MOS 5.1 + 5.3). Cheap runs only:
one tree layer at a time, cached WMI/ntdll snapshots, no force refresh."""

import pytest

from moslab.core import iodev


def test_tree_root_shape():
    r = iodev.tree(limit=20)
    assert r["count"] >= 1
    assert len(r["items"]) == r["count"]
    n = r["items"][0]
    for key in ("devinst", "id", "name", "cls", "service",
                "started", "has_problem", "has_children"):
        assert key in n
    assert "\\" in n["id"]


def test_tree_limit_and_cap():
    r = iodev.tree(limit=3)
    assert r["count"] == 3 and r["capped"] is True
    with pytest.raises(Exception):
        iodev.tree(limit=0)
    with pytest.raises(Exception):
        iodev.tree(limit=501)


def test_tree_sublayer():
    root = iodev.tree(limit=10)
    parent = next((n for n in root["items"] if n["has_children"]), None)
    assert parent is not None
    sub = iodev.tree(parent["id"], limit=50)
    assert sub["count"] >= 1
    assert all("\\" in it["id"] for it in sub["items"])


def test_tree_unknown_parent():
    with pytest.raises(Exception):
        iodev.tree(r"HTREE\ROOT\NOPE", limit=5)


def test_resources_rows():
    r = iodev.resources()
    assert r["count"] >= 1
    assert len(r["rows"]) == r["count"]
    kinds = {row["kind"] for row in r["rows"]}
    assert kinds <= {"irq", "port", "mem"}
    for row in r["rows"]:
        if row["kind"] == "irq":
            assert row["end"] is None and 0 <= row["value"] < 65536
        else:
            assert row["end"] is not None and row["end"] >= row["value"]
    # sorted by (kind, value) within each kind
    vals = [(row["kind"], row["value"]) for row in r["rows"]]
    assert vals == sorted(vals)


def test_kernel_modules_snapshot():
    r = iodev.kernel_modules()
    assert r["count"] >= 50
    assert len(r["items"]) == r["count"]
    sizes = [m["size"] for m in r["items"]]
    assert sizes == sorted(sizes, reverse=True)   # largest first
    first = r["items"][0]
    assert first["name"].endswith(".sys")
    assert "\\" in first["path"]


def test_device_detail_links_module():
    # walk the tree until a node carries a service with a resolvable image
    target = None
    for root_node in iodev.tree(limit=200)["items"]:
        if root_node["service"] and not root_node["has_children"]:
            target = root_node
            break
    if target is None:
        pytest.skip("no leaf node with a service in the first layer")
    d = iodev.device_detail(target["id"])
    assert d["service"] == target["service"]
    if d["driver_path"]:
        base = d["driver_path"].rsplit("\\", 1)[-1].lower()
        names = {m["name"].lower() for m in iodev.kernel_modules()["items"]}
        if base in names:
            assert d["driver_module"].lower() == base
        else:
            assert d["driver_module"] == ""   # image not currently loaded
