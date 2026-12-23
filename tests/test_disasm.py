# -*- coding: utf-8 -*-
"""Disassembly engine tests (capstone model + flow edges; read-only paths only)."""
import os
import sys

import pytest

sys.path.insert(0, ".")
from moslab.core import addrspace as AS
from moslab.core import disasm as DA
from moslab.core.errors import MoslabError


def test_x86_64_basic_stream():
    r = DA.disassemble(bytes.fromhex("554889e5b82a000000c3"), 0x140001000)
    assert r["count"] == 4
    ins = r["instructions"]
    assert [i["mnemonic"] for i in ins] == ["push", "mov", "mov", "ret"]
    assert ins[0]["type"] == "none" and ins[-1]["type"] == "ret"
    assert ins[1]["operators"] == "rbp, rsp"
    assert ins[3]["bytes"] == "c3"
    # virtual addresses follow the load address, sizes are cumulative
    assert ins[0]["address"] == 0x140001000 and ins[1]["address"] == 0x140001001
    assert ins[0]["offset"] == 0 and ins[-1]["offset"] == 9
    assert r["edge_count"] == 0


def test_jump_target_and_flow_edge():
    # jmp +2 then three nops: the jump targets the instruction at load+4
    r = DA.disassemble(bytes.fromhex("eb02909090"), 0x1000)
    ins = r["instructions"]
    assert ins[0]["type"] == "jump" and ins[0]["target"] == 0x1004
    assert r["edge_count"] == 1
    e = r["edges"][0]
    assert e["source"] == 0 and e["target"] == 3 and e["lane"] == 0
    assert e["source_slot_count"] == 1 and e["target_slot_count"] == 1


def test_overlapping_spans_get_distinct_lanes():
    # two forward jmps whose spans overlap land on different gutter lanes
    data = bytes.fromhex("e90b000000") + bytes.fromhex("e90e000000") + b"\x90" * 15
    r = DA.disassemble(data, 0x1000)
    assert r["edge_count"] == 2
    lanes = sorted(e["lane"] for e in r["edges"])
    assert lanes == [0, 1]


def test_data_skip_on_invalid_bytes():
    # ff ff is invalid in x86-64: becomes .byte entries, the stream continues
    # (SKIPDATA may resume with a longer instruction spanning across them)
    data = bytes.fromhex("ffffff9090c3")
    r = DA.disassemble(data, 0x1000)
    ins = r["instructions"]
    assert ins[0]["type"] == "data" and ins[0]["mnemonic"] == ".byte" and ins[0]["size"] == 1
    assert ins[0]["operators"] == "0xff" and ins[0]["bytes"] == "ff"
    assert ins[1]["type"] == "data"
    assert ins[-1]["type"] == "ret"          # the stream runs to the end of the buffer
    assert sum(i["size"] for i in ins) == len(data)   # full coverage, no gaps


def test_syntax_att_and_masm():
    att = DA.disassemble(b"\x55", 0x1000, syntax="att")
    assert att["instructions"][0]["mnemonic"] == "pushq"
    assert att["instructions"][0]["operators"] == "%rbp"
    masm = DA.disassemble(b"\x55", 0x1000, syntax="masm")
    assert masm["instructions"][0]["operators"] == "rbp"


def test_thumb_mode():
    r = DA.disassemble(bytes.fromhex("00bf7047"), 0x1000, arch="arm", mode="thumb")
    assert [i["mnemonic"] for i in r["instructions"]] == ["nop", "bx"]
    assert r["instructions"][1]["operators"] == "lr"


def test_arm_rejects_x86_syntax():
    with pytest.raises(MoslabError) as ei:
        DA.disassemble(b"\x00\xbf", 0x1000, arch="arm", mode="thumb", syntax="att")
    assert ei.value.code == "dis_arch"


def test_unknown_mode_raises():
    with pytest.raises(MoslabError) as ei:
        DA.disassemble(b"\x55", 0x1000, arch="x86", mode="42")
    assert ei.value.code == "dis_arch"


def test_arches_registry():
    r = DA.arches()
    ids = {a["id"] for a in r["arches"]}
    assert {"x86", "arm", "arm64"} <= ids
    x86 = next(a for a in r["arches"] if a["id"] == "x86")
    assert [m["id"] for m in x86["modes"]] == ["16", "32", "64"]
    assert x86["syntax"] == ["intel", "att", "masm"]


def test_disasm_preview_own_memory():
    marker = b"MOSLAB_DISASM_MARKER_0123456789"
    addr = id(marker)
    r = DA.disasm_preview(os.getpid(), addr, 64)
    assert r["read"] == 64 and r["addr"].startswith("0x")
    assert r["load"] == r["addr"]          # load defaults to the sampled address
    assert r["count"] > 0
    assert r["instructions"][0]["address"] == addr


def test_disasm_preview_explicit_load():
    marker = b"MOSLAB_DISASM_MARKER2_0123456789"
    r = DA.disasm_preview(os.getpid(), id(marker), 64, load=0x140000000)
    assert int(r["load"], 16) == 0x140000000
    assert r["instructions"][0]["address"] == 0x140000000


def test_disasm_preview_rejects_free_region():
    with pytest.raises(MoslabError) as ei:
        DA.disasm_preview(os.getpid(), 0x10000)
    assert ei.value.code == "as_not_readable"


def test_read_bytes_own_memory():
    marker = b"MOSLAB_READ_BYTES_MARKER_0123456789"
    data = AS.read_bytes(os.getpid(), id(marker), 64)
    assert b"MOSLAB" in data
    with pytest.raises(MoslabError) as ei:
        AS.read_bytes(os.getpid(), 0x10000, 64)
    assert ei.value.code == "as_not_readable"
