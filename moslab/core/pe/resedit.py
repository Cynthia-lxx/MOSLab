"""PE resource editor: extract, replace (full .rsrc section rebuild), pack.

Resource replacement uses the Resource Hacker approach — rebuild the whole
.rsrc section content from the three-level directory tree read by pefile
(type / name / lang):
- New content ≤ old section raw size: overwrite in place (zero-padded);
- Larger: allowed to grow the file only when .rsrc is the last section
  (updating SizeOfImage);
- Output is always written to a new file; in-place save = overwrite the
  original (an automatic .bak backup is kept).
"""

from __future__ import annotations

import io
import os
import struct
import zipfile
from pathlib import Path

import pefile

from moslab.core.errors import MoslabError, NotFoundError
from moslab.core.pe.parser import (
    RESOURCE_TYPE_NAMES,
    _entry_label,
    _ensure_dirs,
    _load,
)

RESOURCE_TYPE_NAMES_INV = {v: k for k, v in RESOURCE_TYPE_NAMES.items()}


# ---------------------------------------------------------------- helpers

def _walk(pe: pefile.PE) -> list[dict]:
    """Flatten the resource tree into [{type,name,lang,codepage,data}] (data is bytes).

    type/name keep the id-vs-string distinction: label is the manifest
    display name; is_name marks whether it is a directory string name (a
    numeric id's label is a decimal string).
    """
    _ensure_dirs(pe, "resources")
    root = getattr(pe, "DIRECTORY_ENTRY_RESOURCE", None)
    if root is None:
        return []
    out = []
    for rtype in root.entries:
        tlabel, _tid = _entry_label(rtype, is_type=True)
        for rname in rtype.directory.entries:
            nlabel, _nid = _entry_label(rname, is_type=False)
            for rlang in rname.directory.entries:
                lang = getattr(rlang.struct, "Id", 0) or 0
                data = bytes(pe.get_data(rlang.data.struct.OffsetToData,
                                         rlang.data.struct.Size))
                out.append({
                    "type": tlabel, "name": nlabel, "lang": lang,
                    "codepage": rlang.data.struct.CodePage, "data": data,
                })
    return out


def extract(path: str, rtype: str, name: str, lang: int) -> bytes:
    """Extract a single resource's data by (type, name, lang)."""
    pe = _load(path)
    for it in _walk(pe):
        if it["type"] == rtype and it["name"] == name and it["lang"] == int(lang):
            return it["data"]
    raise NotFoundError(
        f"resource ({rtype}, {name}, lang={lang}) not found in {path}")


def pack_zip(path: str) -> tuple[bytes, int, list[dict]]:
    """Pack all resources into a zip (type/name_lang.bin); returns (zip bytes, count, manifest)."""
    pe = _load(path)
    items = _walk(pe)
    buf = io.BytesIO()
    manifest = []
    used: set[str] = set()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        for it in items:
            fname = f"{it['type']}/{it['name']}_lang{it['lang']}.bin"
            while fname in used:
                fname = fname[:-4] + f"_{len(used)}.bin"
            used.add(fname)
            zf.writestr(fname, it["data"])
            manifest.append({"file": fname, "type": it["type"],
                             "name": it["name"], "lang": it["lang"],
                             "size": len(it["data"])})
    return buf.getvalue(), len(items), manifest


# ---------------------------------------------------------------- rebuild

def _checksum(data: bytes) -> int:
    """PE header CheckSum algorithm: 16-bit word zero-sum + carry folding + length."""
    if len(data) % 2:
        data += b"\x00"
    total = 0
    for i in range(0, len(data), 2):
        total += data[i] + (data[i + 1] << 8)
        total = (total & 0xFFFF) + (total >> 16)
    total = (total & 0xFFFF) + (total >> 16)
    return (total + len(data)) & 0xFFFFFFFF


def _checksum_offset(pe: pefile.PE) -> int:
    """File offset of the CheckSum field: DOS header + signature + FileHeader + 64."""
    return pe.DOS_HEADER.e_lfanew + 4 + 20 + 64


def _rva_to_offset(pe: pefile.PE, rva: int) -> int | None:
    for s in pe.sections:
        va, vsz = s.VirtualAddress, max(s.Misc_VirtualSize, s.SizeOfRawData)
        if va <= rva < va + vsz:
            return rva - va + s.PointerToRawData
    return None


def _build_section_blob(items: list[dict], section_rva: int) -> bytes:
    """Rebuild the .rsrc section image from the flattened manifest.

    Layout: root directory → per-type directories → per-name directories →
    data descriptor array → directory name UTF-16 strings → 8-aligned data
    blocks.
    """
    # three-level tree (read order preserved); each level records (label, is_name, id)
    types: list[tuple[str, bool, int | None]] = []
    names_of: dict[str, list[tuple[str, bool, int | None]]] = {}
    langs_of: dict[tuple[str, str], list[int]] = {}
    leaf: dict[tuple[str, str, int], dict] = {}
    for it in items:
        t, n, l = it["type"], it["name"], it["lang"]
        if not any(x[0] == t for x in types):
            if t.isdigit():                      # numeric id (decimal string in the manifest)
                is_name, tid = False, int(t)
            elif t.startswith("type_"):          # fallback label for unknown numeric ids
                is_name, tid = False, int(t[5:])
            elif t in RESOURCE_TYPE_NAMES_INV:   # friendly label for standard types (numeric types!)
                is_name, tid = False, RESOURCE_TYPE_NAMES_INV[t]
            else:                                # a genuine directory string name
                is_name, tid = True, None
            types.append((t, is_name, tid))
        names_of.setdefault(t, [])
        if not any(x[0] == n for x in names_of[t]):
            names_of[t].append((n, not n.isdigit(), None))
        bucket = langs_of.setdefault((t, n), [])
        if l not in bucket:
            bucket.append(l)
        leaf[(t, n, l)] = it

    # canonical ordering: named entries first (ascending by lowercase), numeric-id entries after (ascending)
    def _dir_sort(x: tuple[str, bool, int | None]) -> tuple:
        label, is_name, tid = x
        if is_name:
            return (0, label.lower(), 0)
        return (1, "", tid if tid is not None else int(label))

    ordered_types = sorted(types, key=_dir_sort)
    ordered_names = {t: sorted(names_of[t], key=_dir_sort) for t in names_of}
    for k in langs_of:
        langs_of[k] = sorted(langs_of[k])

    n_types = len(types)
    n_leaves = len(items)

    # directory name string area (only is_name entries)
    named = [x for x in types if x[1]] + [x for v in names_of.values() for x in v if x[1]]
    str_off: dict[str, int] = {}
    str_area_size = sum(2 + 2 * len(s) for s in {x[0] for x in named})

    dir_size = (16 + 8 * n_types) + sum(16 + 8 * len(names_of[t]) for t, _, _ in types) \
        + sum(16 + 8 * len(langs_of[(t, n)]) for t in names_of for n, _, _ in names_of[t])
    desc_base = dir_size
    str_base = desc_base + 16 * n_leaves
    cur = (str_base + str_area_size + 7) & ~7

    type_dir_off = {}
    o = 16 + 8 * n_types
    for t, _, _ in ordered_types:
        type_dir_off[t] = o
        o += 16 + 8 * len(names_of[t])
    name_dir_off = {}
    for t, _, _ in ordered_types:
        for n, _, _ in ordered_names[t]:
            name_dir_off[(t, n)] = o
            o += 16 + 8 * len(langs_of[(t, n)])

    blob = bytearray(cur)
    pos = str_base
    for s in sorted({x[0] for x in named}):
        raw = s.encode("utf-16-le")
        struct.pack_into("<H", blob, pos, len(s))
        blob[pos + 2:pos + 2 + len(raw)] = raw
        str_off[s] = pos
        pos += 2 + len(raw)

    def entry(name_field: int, off_field: int, is_sub: bool) -> bytes:
        if is_sub:
            off_field |= 0x80000000
        return struct.pack("<II", name_field, off_field)

    # data descriptor array (slot order matches directory traversal order)
    slots: dict[tuple[str, str, int], tuple[int, int]] = {}
    idx = 0
    data_off = cur
    for t, _, _ in ordered_types:
        for n, _, _ in ordered_names[t]:
            for l in langs_of[(t, n)]:
                it = leaf[(t, n, l)]
                struct.pack_into("<IIII", blob, desc_base + 16 * idx,
                                 section_rva + data_off, len(it["data"]),
                                 it["codepage"], 0)
                slots[(t, n, l)] = (desc_base + 16 * idx, data_off)
                data_off = (data_off + len(it["data"]) + 7) & ~7
                idx += 1

    # root directory: named / id counts must be written separately
    n_named_t = sum(1 for x in ordered_types if x[1])
    n_id_t = n_types - n_named_t
    struct.pack_into("<IIHHHH", blob, 0, 0, 0, 0, 0, n_named_t, n_id_t)
    off = 16
    for t, is_name, tid in ordered_types:
        field = (str_off[t] | 0x80000000) if is_name else (tid or 0)
        blob[off:off + 8] = entry(field, type_dir_off[t], True)
        off += 8
    for t, is_name, tid in ordered_types:
        o = type_dir_off[t]
        n_names_t = ordered_names[t]
        n_named_n = sum(1 for x in n_names_t if x[1])
        n_id_n = len(n_names_t) - n_named_n
        struct.pack_into("<IIHHHH", blob, o, 0, 0, 0, 0, n_named_n, n_id_n)
        o += 16
        for n, n_is_name, nid in n_names_t:
            field = (str_off[n] | 0x80000000) if n_is_name else (nid or int(n))
            blob[o:o + 8] = entry(field, name_dir_off[(t, n)], True)
            o += 8
    for t, is_name, tid in ordered_types:
        for n, n_is_name, nid in ordered_names[t]:
            o = name_dir_off[(t, n)]
            langs = langs_of[(t, n)]
            struct.pack_into("<IIHHHH", blob, o, 0, 0, 0, 0, 0, len(langs))
            o += 16
            for l in langs:
                desc_off, _ = slots[(t, n, l)]
                blob[o:o + 8] = entry(l & 0x7FFFFFFF, desc_off, False)
                o += 8
    # the blob must be pre-grown to its final size before writing data blocks —
    # bytearray slice assignment clamps an out-of-range start to the current
    # end (append) and never lands at it_off.
    if len(blob) < data_off:
        blob.extend(b"\x00" * (data_off - len(blob)))
    for (t, n, l), (_, it_off) in slots.items():
        it = leaf[(t, n, l)]
        blob[it_off:it_off + len(it["data"])] = it["data"]
    if os.environ.get("moslab_RESDEBUG"):
        bad = sum(1 for k, (_, off) in slots.items()
                  if blob[off:off + len(leaf[k]["data"])] != leaf[k]["data"])
        print("RESDEBUG:", "OK" if not bad else f"{bad} mismatches")
    return bytes(blob)


def replace_resources(path: str, replacements: list[dict],
                      out_path: str | None = None, in_place: bool = False) -> dict:
    """Replace several resources and rebuild the .rsrc section. replacements: [{type,name,lang,data(bytes),codepage?}]"""
    src = Path(path)
    if not src.is_absolute():
        src = Path.cwd() / src
    src = src.resolve()
    if not src.is_file():
        raise NotFoundError(f"file not found: {src}")
    # parser._load must not be used: it mmaps file paths and its cache never
    # releases, so while the mapping lives the same file cannot be reopened
    # in write mode (errno 22 on Windows). Here the bytes are read and a PE
    # is built from them.
    file_bytes = src.read_bytes()
    pe = pefile.PE(data=file_bytes)
    _ensure_dirs(pe, "resources")
    root = getattr(pe, "DIRECTORY_ENTRY_RESOURCE", None)
    if root is None:
        raise MoslabError("no_resources", "file has no .rsrc section")
    section = None
    for s in pe.sections:
        if s.Name.rstrip(b"\x00") == b".rsrc":
            section = s
            break
    if section is None:
        raise MoslabError("no_resources", "no .rsrc section found")

    items = _walk(pe)
    keymap = {(it["type"], it["name"], it["lang"]): it for it in items}
    replaced = []
    for rep in replacements or []:
        key = (rep["type"], str(rep["name"]), int(rep["lang"]))
        if key not in keymap:
            raise MoslabError("unknown_resource",
                             f"resource ({key[0]}, {key[1]}, lang={key[2]}) not found")
        it = keymap[key]
        it["data"] = bytes(rep["data"])
        if rep.get("codepage") is not None:
            it["codepage"] = int(rep["codepage"])
        replaced.append(key)

    rsrc = _build_section_blob(items, section.VirtualAddress)

    raw = bytearray(file_bytes)
    old_raw = section.SizeOfRawData
    sec_align = pe.OPTIONAL_HEADER.SectionAlignment
    file_align = pe.OPTIONAL_HEADER.FileAlignment
    new_virtual = (len(rsrc) + sec_align - 1) // sec_align * sec_align
    new_raw = (len(rsrc) + file_align - 1) // file_align * file_align

    grew = len(rsrc) > old_raw
    sec_idx = pe.sections.index(section)
    opt_off = pe.DOS_HEADER.e_lfanew + 4 + 20
    sec_hdr_base = opt_off + pe.FILE_HEADER.SizeOfOptionalHeader
    dd_off = opt_off + pe.FILE_HEADER.SizeOfOptionalHeader \
        - 8 * pe.OPTIONAL_HEADER.NumberOfRvaAndSizes

    if not grew:
        start = section.PointerToRawData
        raw[start:start + len(rsrc)] = rsrc
        raw[start + len(rsrc):start + old_raw] = b"\x00" * (old_raw - len(rsrc))
    else:
        # .rsrc grew: rebuild the file wholesale — the new section image
        # replaces the old region and the content after it shifts.
        # (Cannot just append: the rebuilt blob's directory/descriptor
        # layout differs from the original file)
        start = section.PointerToRawData
        old_end = start + old_raw
        delta = new_raw - old_raw
        later_va = [s.VirtualAddress for s in pe.sections
                    if s.VirtualAddress > section.VirtualAddress]
        if later_va and section.VirtualAddress + new_virtual > min(later_va):
            raise MoslabError(
                "rsrc_not_last",
                "growing .rsrc would overlap the next section's virtual range")
        blob_padded = rsrc + b"\x00" * (new_raw - len(rsrc))
        raw = bytearray(raw[:start]) + bytearray(blob_padded) + bytearray(raw[old_end:])
        # sections located after the old .rsrc: PointerToRawData += delta
        for i, s in enumerate(pe.sections):
            if s.PointerToRawData >= old_end and s.PointerToRawData > 0:
                struct.pack_into("<I", raw, sec_hdr_base + i * 40 + 20,
                                 s.PointerToRawData + delta)
        # debug directory entries' PointerToRawData (RVA unchanged, file offset shifts)
        dbg = pe.OPTIONAL_HEADER.DATA_DIRECTORY[6]
        if dbg.VirtualAddress:
            dbg_off = _rva_to_offset(pe, dbg.VirtualAddress)
            if dbg_off is not None:
                for i in range(dbg.Size // 28):
                    p = dbg_off + 28 * i
                    ptr = struct.unpack_from("<I", raw, p + 24)[0]
                    if ptr >= old_end:
                        struct.pack_into("<I", raw, p + 24, ptr + delta)
        # the security directory (index 4) VirtualAddress is a file offset, not an RVA
        sec_dir = pe.OPTIONAL_HEADER.DATA_DIRECTORY[4]
        if sec_dir.VirtualAddress and sec_dir.VirtualAddress >= old_end:
            struct.pack_into("<I", raw, dd_off + 8 * 4,
                             sec_dir.VirtualAddress + delta)
    new_raw_final = max(old_raw, new_raw)

    # section header / SizeOfImage modifications must be written back into the file bytes (assignment on the pefile object is not persisted)
    sec_off = sec_hdr_base + sec_idx * 40
    struct.pack_into("<I", raw, sec_off + 8, len(rsrc))          # VirtualSize
    struct.pack_into("<I", raw, sec_off + 16, new_raw_final)     # SizeOfRawData
    size_of_image = max(pe.OPTIONAL_HEADER.SizeOfImage,
                        section.VirtualAddress + new_virtual)
    struct.pack_into("<I", raw, opt_off + 56, size_of_image)     # SizeOfImage

    ck_off = _checksum_offset(pe)
    raw[ck_off:ck_off + 4] = b"\x00" * 4
    ck = _checksum(bytes(raw))
    struct.pack_into("<I", raw, ck_off, ck)

    backup = None
    if in_place:
        bak = src.with_suffix(src.suffix + ".bak")
        if not bak.exists():
            bak.write_bytes(src.read_bytes())
        backup = str(bak)
        target = src
    else:
        target = Path(out_path or str(src.with_suffix(".patched")))
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(bytes(raw))
    return {
        "path": str(target), "backup": backup,
        "replaced": [list(k) for k in replaced],
        "rsrc_size": len(rsrc), "old_rsrc_size": old_raw, "grew": grew,
        "checksum": f"0x{ck:08X}",
    }
