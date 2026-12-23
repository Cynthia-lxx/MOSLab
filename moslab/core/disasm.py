# -*- coding: utf-8 -*-
"""Static disassembly engine for the addressspace inspector (capstone 5.x).

Instruction model and control-flow edges follow the ImHex disassembler
(Refs/ImHex/plugins/disassembler): region-relative offsets stay separate from
virtual addresses, invalid bytes are skipped as ``.byte`` data entries, and
direct jump/call targets inside the listing are wired into flow edges. Lane
assignment (which gutter column an edge occupies) and endpoint slots are
computed here so the frontend only draws the lines.

Read-only: disasm_preview reads target memory through the same region gate as
hex_preview; no write primitive is involved.
"""
from __future__ import annotations

import capstone as _cs

from moslab.core import addrspace
from moslab.core.errors import MoslabError

MAX_DISASM = 64 * 1024   # hard cap per disassemble call (explicit trigger)

# ---- architecture registry: id -> modes + syntax availability ---------------
# Windows-native archs only for now; the registry shape leaves room for more.
_ARCHES = [
    {"id": "x86", "name": "x86",
     "modes": [{"id": "16", "name": "16-bit"}, {"id": "32", "name": "32-bit"}, {"id": "64", "name": "64-bit"}],
     "default_mode": "64", "syntax": ["intel", "att", "masm"], "default_syntax": "intel"},
    {"id": "arm", "name": "ARM",
     "modes": [{"id": "arm", "name": "ARM"}, {"id": "thumb", "name": "Thumb"}],
     "default_mode": "arm", "syntax": []},
    {"id": "arm64", "name": "ARM64",
     "modes": [{"id": "arm", "name": "ARM"}],
     "default_mode": "arm", "syntax": []},
]

_MODES = {
    ("x86", "16"): (_cs.CS_ARCH_X86, _cs.CS_MODE_16),
    ("x86", "32"): (_cs.CS_ARCH_X86, _cs.CS_MODE_32),
    ("x86", "64"): (_cs.CS_ARCH_X86, _cs.CS_MODE_64),
    ("arm", "arm"): (_cs.CS_ARCH_ARM, _cs.CS_MODE_ARM),
    ("arm", "thumb"): (_cs.CS_ARCH_ARM, _cs.CS_MODE_THUMB),
    ("arm64", "arm"): (_cs.CS_ARCH_ARM64, _cs.CS_MODE_ARM),
}

_SYNTAX = {"intel": _cs.CS_OPT_SYNTAX_INTEL, "att": _cs.CS_OPT_SYNTAX_ATT,
           "masm": _cs.CS_OPT_SYNTAX_MASM}

_TYPE_BY_GROUP = ((_cs.CS_GRP_CALL, "call"), (_cs.CS_GRP_JUMP, "jump"),
                  (_cs.CS_GRP_RET, "ret"), (_cs.CS_GRP_INT, "int"))

_MASK64 = (1 << 64) - 1


def arches() -> dict:
    return {"arches": _ARCHES}


def _build(arch: str, mode: str, syntax: str):
    key = (arch, mode)
    if key not in _MODES:
        raise MoslabError("dis_arch", f"Unknown arch/mode: {arch}/{mode}")
    cs_arch, cs_mode = _MODES[key]
    md = _cs.Cs(cs_arch, cs_mode)
    available = next((a["syntax"] for a in _ARCHES if a["id"] == arch), [])
    if not syntax:
        syntax = next((a["default_syntax"] for a in _ARCHES if a["id"] == arch and "default_syntax" in a), "")
    elif syntax not in available:
        raise MoslabError("dis_arch", f"Syntax {syntax} is not available for {arch}")
    if syntax:
        md.syntax = _SYNTAX[syntax]
    md.detail = True
    return md


def disassemble(data: bytes, load: int = 0, arch: str = "x86", mode: str = "64",
                syntax: str = "") -> dict:
    """Disassemble raw bytes. ``load`` is the virtual address of ``data[0]``.

    Single capstone pass with SKIPDATA on: invalid bytes become .byte entries
    so data gaps and alignment padding never stop the stream (capstone may
    resume with a longer instruction spanning across them, same as ImHex)."""
    md = _build(arch, mode, syntax)
    md.detail = True
    md.skipdata = True
    instructions: list[dict] = []
    for insn in md.disasm(data, load):
        if insn.mnemonic == ".byte":
            instructions.append({"offset": insn.address - load, "address": insn.address,
                                 "size": 1, "mnemonic": ".byte", "operators": insn.op_str,
                                 "bytes": insn.bytes.hex(" "), "type": "data", "target": None})
            continue
        itype = "none"
        for grp, name in _TYPE_BY_GROUP:
            if grp in insn.groups:
                itype = name
                break
        target = None
        if itype in ("call", "jump"):
            for op in reversed(insn.operands):
                if op.type == _cs.CS_OP_IMM:
                    target = op.imm & _MASK64 if op.imm < 0 else op.imm
                    break
        instructions.append({"offset": insn.address - load, "address": insn.address,
                             "size": insn.size, "mnemonic": insn.mnemonic,
                             "operators": insn.op_str,
                             "bytes": insn.bytes.hex(" "),
                             "type": itype, "target": target})

    edges = _flow_edges(instructions)
    return {"count": len(instructions), "instructions": instructions,
            "edges": edges, "edge_count": len(edges)}


def _flow_edges(instructions: list[dict]) -> list[dict]:
    """Direct jump/call targets inside the listing, with lane assignment.

    Faithful port of ImHex findFlowEdges: edges sorted by span, one lane per
    non-overlapping target span (interval scheduling), endpoint slots spread
    multiple edges hitting the same row."""
    index_by_addr = {ins["address"]: i for i, ins in enumerate(instructions)}
    edges = []
    for i, ins in enumerate(instructions):
        if ins["type"] in ("call", "jump") and ins["target"] is not None:
            j = index_by_addr.get(ins["target"])
            if j is not None and j != i:
                edges.append({"source": i, "target": j})
    if not edges:
        return edges
    edges.sort(key=lambda e: (min(e["source"], e["target"]),
                              max(e["source"], e["target"]), e["source"], e["target"]))

    groups: list[dict] = []
    group_index: dict[int, int] = {}
    for e in edges:
        start, end = min(e["source"], e["target"]), max(e["source"], e["target"])
        idx = group_index.setdefault(e["target"], len(groups))
        if idx == len(groups):
            groups.append({"target": e["target"], "start": start, "end": end, "lane": 0})
        else:
            g = groups[idx]
            g["start"] = min(g["start"], start)
            g["end"] = max(g["end"], end)
    groups.sort(key=lambda g: (g["start"], g["end"], g["target"]))

    lane_ends: list[int] = []
    dest_lanes = [0] * len(instructions)
    for g in groups:
        lane = next((k for k, end in enumerate(lane_ends) if end < g["start"]), None)
        if lane is None:
            g["lane"] = len(lane_ends)
            lane_ends.append(g["end"])
        else:
            g["lane"] = lane
            lane_ends[lane] = g["end"]
        dest_lanes[g["target"]] = g["lane"]

    n = len(instructions)
    endpoint_counts = [0] * n
    has_incoming = [False] * n
    for e in edges:
        endpoint_counts[e["source"]] += 1
        has_incoming[e["target"]] = True
    for i, inc in enumerate(has_incoming):
        if inc:
            endpoint_counts[i] += 1

    next_slot = [0] * n
    dest_slot: dict[int, int] = {}
    for e in edges:
        e["source_slot"] = next_slot[e["source"]]
        next_slot[e["source"]] += 1
        e["source_slot_count"] = endpoint_counts[e["source"]]
        if e["target"] not in dest_slot:
            dest_slot[e["target"]] = next_slot[e["target"]]
            next_slot[e["target"]] += 1
        e["target_slot"] = dest_slot[e["target"]]
        e["target_slot_count"] = endpoint_counts[e["target"]]
        e["lane"] = dest_lanes[e["target"]]
    return edges


def disasm_preview(pid: int, addr: int, length: int = MAX_DISASM, load: int | None = None,
                   arch: str = "x86", mode: str = "64", syntax: str = "") -> dict:
    """Bounded read-only disassembly of target memory (explicit trigger)."""
    length = max(1, min(int(length), MAX_DISASM))
    data = addrspace.read_bytes(pid, addr, length)
    if load is None:
        load = addr
    out = disassemble(data, load, arch, mode, syntax)
    out["addr"] = f"0x{addr:012X}"
    out["load"] = f"0x{load:012X}"
    out["read"] = len(data)
    return out
