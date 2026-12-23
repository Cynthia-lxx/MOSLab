"""Packed-detection report (core.pe.parser.packed_report).

Two fixtures:
- a hand-crafted minimal PE with an empty import directory (the
  "no_imports" verdict path);
- the real System32 kernel32.dll (a normal image with a healthy import
  table) as the not-packed path.
"""

import os
import struct
from pathlib import Path

import pytest

from moslab.core.pe import parser
from moslab.core.pe.parser import packed_report

SYSTEM32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
KERNEL32 = SYSTEM32 / "kernel32.dll"


def _build_minimal_pe() -> bytes:
    """A tiny valid PE32+ image: one section, no import directory."""
    buf = bytearray(0x400 + 0x200)
    buf[0:2] = b"MZ"
    struct.pack_into("<I", buf, 0x3C, 0x40)          # e_lfanew
    pe = bytearray()
    pe += b"PE\x00\x00"
    # COFF: machine amd64, 1 section, big optional header, dll+exec image
    pe += struct.pack("<HHIIIHH", 0x8664, 1, 0, 0, 0, 240, 0x2022)
    # Optional header PE32+ (112 bytes): magic, entry 0, image base, sizes
    opt = struct.pack(
        "<HBBIIIIIQIIHHHHHHIIIIHHQQQQII",
        0x20B,            # magic PE32+
        14, 0,            # linker
        0x200, 0, 0,      # code / initialized / uninitialized
        0,                # entry point
        0x1000,           # base of code
        0x140000000,      # image base
        0x1000, 0x200,    # section / file alignment
        6, 0, 0, 0, 6, 0, # version fields
        0,                # win32 version
        0x3000,           # size of image
        0x400,            # size of headers
        0,                # checksum
        3,                # subsystem console
        0,                # dll characteristics
        0x100000, 0x1000, 0x100000, 0x1000,  # stack/heap
        0, 16,            # loader flags, number of rva and sizes
    )
    assert len(opt) == 112, len(opt)
    opt += b"\x00" * (16 * 8)                     # data directories: all empty
    pe += opt
    # Section header: .text mapped at 0x1000, raw at 0x400, exec+read
    pe += struct.pack("<8sIIIIIIHHI", b".text", 0x100, 0x1000, 0x200, 0x400,
                      0, 0, 0, 0, 0x60000020)
    buf[0x40:0x40 + len(pe)] = pe
    # section payload: a mild pseudorandom blob (deterministic)
    x = 0x2545F491
    for i in range(0x400, 0x600):
        x = (x * 1103515245 + 12345) & 0xFFFFFFFF
        buf[i] = (x >> 16) & 0xFF
    return bytes(buf)


@pytest.fixture()
def minimal_pe(tmp_path: Path) -> str:
    p = tmp_path / "minimal.dll"
    p.write_bytes(_build_minimal_pe())
    return str(p)


def test_no_imports_flags_packed(minimal_pe: str) -> None:
    r = packed_report(minimal_pe)
    assert r["import_modules"] == 0
    assert r["import_functions"] == 0
    assert "no_imports" in r["reasons"]
    assert r["packed"] is True
    assert r["size_of_image"] == 0x3000
    assert any(s["name"] == ".text" and s["executable"] for s in r["sections"])


@pytest.mark.skipif(not KERNEL32.exists(), reason="kernel32.dll not found")
def test_normal_image_not_packed() -> None:
    r = packed_report(str(KERNEL32))
    assert r["import_modules"] >= 3
    assert r["import_functions"] > 20
    assert r["packed"] is False
    assert "packer_sections" not in r["reasons"]
    assert "no_imports" not in r["reasons"]
    assert r["dlls"] and all(d["dll"] for d in r["dlls"])
    # the dll list is capped at 64 entries
    assert len(r["dlls"]) == min(r["import_modules"], 64)
    assert r["dll_truncated"] == (r["import_modules"] > 64)


@pytest.mark.skipif(not KERNEL32.exists(), reason="kernel32.dll not found")
def test_counts_are_consistent() -> None:
    r = packed_report(str(KERNEL32))
    if not r["dll_truncated"]:
        assert sum(d["functions"] for d in r["dlls"]) == r["import_functions"]
    assert len(r["dlls"]) == r["import_modules"] or r["dll_truncated"]
    # delay-import entries are labelled as such
    assert r["delay_modules"] <= r["import_modules"]


def test_fieldmap_regions(minimal_pe: str) -> None:
    fm = parser.fieldmap(minimal_pe)
    kinds = [r["kind"] for r in fm["regions"]]
    assert kinds[0] == "dos" and kinds[1] == "sig" and kinds[2] == "file"
    assert "optional" in kinds and "dirs" in kinds and "section" in kinds
    dos = fm["regions"][0]
    magic = next(f for f in dos["fields"] if f["name"] == "e_magic")
    assert magic["off"] == 0 and magic["size"] == 2 and magic["value"] == 0x5A4D
    lfanew = next(f for f in dos["fields"] if f["name"] == "e_lfanew")
    assert lfanew["off"] == 0x3C and lfanew["size"] == 4
    sec = next(r for r in fm["regions"] if r["kind"] == "section")
    names = [f["name"] for f in sec["fields"]]
    assert "Name" in names and "VirtualAddress" in names and "Characteristics" in names
    # no overlapping field ranges within a struct
    offs = sorted((f["off"], f["off"] + f["size"]) for f in sec["fields"])
    for (s0, e0), (s1, _) in zip(offs, offs[1:]):
        assert e0 <= s1
    assert fm["headers_len"] >= 0x200 and len(fm["headers_hex"]) == fm["headers_len"] * 2


def test_disasm_type_target_model() -> None:
    from moslab.core.pe import disasm
    from collections import Counter
    r = disasm.disasm(str(KERNEL32), 0, 300) if KERNEL32.exists() else None
    if r is None:
        pytest.skip("kernel32.dll not found")
    types = Counter(i["type"] for i in r["items"])
    assert types["call"] + types["jump"] > 0
    for i in r["items"]:
        if i["type"] in ("call", "jump"):
            assert i["target"] is not None or i["target"] == 0
        if i["type"] == "data":
            assert i["mnemonic"] == "db" and i["size"] == 1
