# -*- coding: utf-8 -*-
"""ISO 9660 read-only parser (MOS 4.5.3 CD-ROM instance) for the fatsim
ISO section, dissected in the same byte-level design language as fileattr's
MFT view: every field carries its offset so the frontend can paint the hex
and highlight the bytes.

- parse(path): validates the .iso suffix and the 2 GB cap, checks the PVD
  signature at sector 16 ("CD001"), dissects the Primary Volume Descriptor
  into named fields (both little- and big-endian twins where the spec
  stores both) and lists the root directory records.
- ls(path, lbn): lists one directory's extent (records never cross sector
  boundaries; a zero length marks padding to skip).

Pure struct parsing, no external dependency. Records list at most 200
entries per directory, names keep their ";1" version suffix off.
"""
from __future__ import annotations

import struct
from pathlib import Path

from moslab.core.errors import MoslabError

SECTOR = 2048
MAX_ISO_BYTES = 2 * 1024 * 1024 * 1024   # plan cap: 2 GB
MAX_ENTRIES = 200

_meta_cache = {}   # path str -> {mtime, size, pvd fields, root lbn}


def _read_sectors(fh, lbn, count):
    fh.seek(lbn * SECTOR)
    return fh.read(count * SECTOR)


def _parse_record(rec: bytes):
    """One directory record (34+ bytes) into dissected fields."""
    rlen = rec[0]
    ext_len = rec[1]
    lbn_le = struct.unpack_from("<I", rec, 2)[0]
    lbn_be = struct.unpack_from(">I", rec, 6)[0]
    size_le = struct.unpack_from("<I", rec, 10)[0]
    size_be = struct.unpack_from(">I", rec, 14)[0]
    date = rec[18:25]
    flags = rec[25]
    name_len = rec[32]
    raw_name = rec[33:33 + name_len]
    if name_len == 1 and raw_name[0] == 0:
        name = "."
    elif name_len == 1 and raw_name[0] == 1:
        name = ".."
    else:
        name = raw_name.decode("ascii", "replace")
        if ";" in name:
            name = name.rsplit(";", 1)[0]
    fields = [
        {"off": 0, "len": 1, "cls": "attr", "name": "DR_Length", "tip": "record length in bytes"},
        {"off": 1, "len": 1, "cls": "rsv", "name": "DR_ExtAttrLen", "tip": "extended attribute record length"},
        {"off": 2, "len": 4, "cls": "clus", "name": "Extent LBN (LE)", "tip": "little-endian logical block number"},
        {"off": 6, "len": 4, "cls": "rsv", "name": "Extent LBN (BE)", "tip": "big-endian twin, both orders are stored"},
        {"off": 10, "len": 4, "cls": "size", "name": "Data Length (LE)", "tip": "little-endian extent size in bytes"},
        {"off": 14, "len": 4, "cls": "rsv", "name": "Data Length (BE)", "tip": "big-endian twin"},
        {"off": 18, "len": 7, "cls": "time", "name": "Recording Date", "tip": "year since 1900, month, day, h, m, s, tz"},
        {"off": 25, "len": 1, "cls": "attr", "name": "File Flags", "tip": "bit0 = directory"},
        {"off": 26, "len": 2, "cls": "rsv", "name": "File Unit / Interleave", "tip": "interleave specifics (unused here)"},
        {"off": 28, "len": 4, "cls": "rsv", "name": "Volume Seq (LE+BE)", "tip": "volume sequence number, both orders"},
        {"off": 32, "len": 1, "cls": "ord", "name": "Name Length", "tip": "identifier length in bytes"},
        {"off": 33, "len": max(0, rlen - 33), "cls": "name", "name": "Identifier", "tip": "name plus ';version' suffix"},
    ]
    return {
        "name": name,
        "lbn": lbn_le,
        "size": size_le,
        "isDir": bool(flags & 0x02),
        "flags": flags,
        "date": {
            "year": 1900 + date[0], "month": date[1], "day": date[2],
            "hour": date[3], "min": date[4], "sec": date[5], "tz": date[6] - 48,
        },
        "recLen": rlen,
        "recExtLen": ext_len,
        "recLbnBe": lbn_be,
        "recSizeBe": size_be,
        "recBytes": list(rec[:rlen]),
        "recFields": fields,
    }


def _dir_entries(data: bytes):
    """Walk one directory extent: records never cross a sector boundary,
    a zero length byte marks padding to the next sector."""
    out = []
    off = 0
    while off < len(data) and len(out) < MAX_ENTRIES:
        rlen = data[off]
        if rlen == 0:
            off = (off // SECTOR + 1) * SECTOR
            continue
        out.append(_parse_record(data[off:off + rlen]))
        off += rlen
    return out


def _pvd_fields(pvd: bytes):
    """Named Primary Volume Descriptor fields, offsets included."""
    def txt(off, ln):
        return pvd[off:off + ln].decode("ascii", "replace").rstrip(" ")
    root = pvd[156:190]
    root_rec = _parse_record(root)
    return {
        "fields": [
            {"off": 0, "len": 1, "cls": "attr", "name": "VD Type", "tip": f"type {pvd[0]}, 1 = Primary Volume Descriptor"},
            {"off": 1, "len": 5, "cls": "name", "name": "Standard ID", "tip": f"'{txt(1, 5)}', the ISO 9660 signature"},
            {"off": 6, "len": 1, "cls": "rsv", "name": "Version", "tip": f"descriptor version {pvd[6]}"},
            {"off": 8, "len": 32, "cls": "name", "name": "System Identifier", "tip": f"'{txt(8, 32)}', the system that wrote this image"},
            {"off": 40, "len": 32, "cls": "name", "name": "Volume Identifier", "tip": f"'{txt(40, 32)}'"},
            {"off": 80, "len": 4, "cls": "size", "name": "Volume Space Size (LE)", "tip": f"{struct.unpack_from('<I', pvd, 80)[0]} logical blocks"},
            {"off": 84, "len": 4, "cls": "rsv", "name": "Volume Space Size (BE)", "tip": "big-endian twin"},
            {"off": 120, "len": 2, "cls": "attr", "name": "Volume Set Size (LE)", "tip": f"{struct.unpack_from('<H', pvd, 120)[0]}"},
            {"off": 124, "len": 2, "cls": "rsv", "name": "Volume Seq Number (LE)", "tip": f"{struct.unpack_from('<H', pvd, 124)[0]}"},
            {"off": 128, "len": 2, "cls": "size", "name": "Logical Block Size (LE)", "tip": f"{struct.unpack_from('<H', pvd, 128)[0]} bytes per block"},
            {"off": 130, "len": 2, "cls": "rsv", "name": "Logical Block Size (BE)", "tip": "big-endian twin"},
            {"off": 132, "len": 4, "cls": "size", "name": "Path Table Size (LE)", "tip": f"{struct.unpack_from('<I', pvd, 132)[0]} bytes"},
            {"off": 136, "len": 4, "cls": "rsv", "name": "Path Table Size (BE)", "tip": "big-endian twin"},
            {"off": 140, "len": 4, "cls": "clus", "name": "L Path Table LBN", "tip": f"type-L path table at block {struct.unpack_from('<I', pvd, 140)[0]}"},
            {"off": 148, "len": 4, "cls": "clus", "name": "M Path Table LBN", "tip": f"type-M path table at block {struct.unpack_from('<I', pvd, 148)[0]}"},
            {"off": 156, "len": 34, "cls": "clus", "name": "Root Dir Record", "tip": "the root directory's own directory record, dissected below"},
            {"off": 318, "len": 128, "cls": "name", "name": "Publisher", "tip": f"'{txt(318, 128)}'"},
            {"off": 572, "len": 128, "cls": "name", "name": "Application Used", "tip": f"'{txt(572, 128)[:40]}…'"},
        ],
        "hexBytes": list(pvd[:192]),   # covers every field through the root record
        "rootRecord": root_rec,
    }


def _load(path_str: str, fh):
    """Signature check + PVD dissection, cached per path/mtime."""
    st = Path(path_str).stat()
    cached = _meta_cache.get(path_str)
    if cached and cached["mtime"] == st.st_mtime and cached["size"] == st.st_size:
        return cached
    pvd = _read_sectors(fh, 16, 1)
    if pvd[1:6] != b"CD001":
        raise MoslabError("iso_signature", "not an ISO 9660 image (no CD001 signature at sector 16)")
    info = _pvd_fields(pvd)
    block = struct.unpack_from("<H", pvd, 128)[0]
    root_lbn = info["rootRecord"]["lbn"]
    root_size = info["rootRecord"]["size"]
    cached = {"mtime": st.st_mtime, "size": st.st_size, "info": info,
              "block": block, "rootLbn": root_lbn, "rootSize": root_size}
    _meta_cache[path_str] = cached
    return cached


def parse(path_str: str):
    """Validate + dissect the PVD + list the root directory."""
    p = Path(path_str)
    if p.suffix.lower() != ".iso":
        raise MoslabError("iso_suffix", "not an .iso file")
    if not p.is_file():
        raise MoslabError("iso_missing", f"file not found: {path_str}")
    if p.stat().st_size > MAX_ISO_BYTES:
        raise MoslabError("iso_too_large", "image too large (2 GB cap)")
    with p.open("rb") as fh:
        meta = _load(path_str, fh)
        root = _dir_entries(_read_sectors(fh, meta["rootLbn"],
                                          max(1, (meta["rootSize"] + SECTOR - 1) // SECTOR)))
    return {
        "path": path_str,
        "sizeBytes": meta["size"],
        "block": meta["block"],
        "rootLbn": meta["rootLbn"],
        "pvd": meta["info"],
        "root": root,
    }


def ls(path_str: str, lbn: int):
    """List one directory extent (records dissected per entry)."""
    p = Path(path_str)
    if p.suffix.lower() != ".iso" or not p.is_file():
        raise MoslabError("iso_unparsed", f"no parsed image: {path_str}")
    if lbn < 16:
        raise MoslabError("iso_dir_block", "bad directory block")
    with p.open("rb") as fh:
        _load(path_str, fh)   # keep the cache warm / validate
        data = _read_sectors(fh, lbn, 1)
    return {"lbn": lbn, "entries": _dir_entries(data)}
