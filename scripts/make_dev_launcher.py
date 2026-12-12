"""Build a brand-icon dev launcher: copy the base pythonw.exe to MOSLab.exe
and embed moslab/resources/app.ico into its PE resource table.

Why two layers of indirection are needed:
  1. On Windows 11 the taskbar button icon is resolved from the process
     executable's embedded icon resource (via the AUMID), not from the runtime
     window icon. Verified dead ends, each with the write confirmed working:
       - WM_SETICON push (big+small HICONs land in the window, taskbar ignores)
       - window-class icon (WinForms Form.Icon, same as pywebview's icon=)
       - .lnk IconLocation (affects the shortcut file, not the running process)
     So the button icon can only come from the exe that owns the process.
  2. The .venv python.exe/pythonw.exe are uv trampolines: they re-exec the
     base interpreter (C:\\Python312), so a rebranded venv stub still shows
     the python icon on the taskbar — the button belongs to the base process.
     A copy of the BASE pythonw.exe is a full interpreter: placed next to
     pyvenv.cfg's parent (i.e. in .venv\\Scripts\\) CPython's getpath picks
     up the venv automatically, with no re-exec. A packaged fspack build
     embeds app.ico for free (pyproject.toml already points at it); this
     reproduces the same branding for day-to-day development. Re-run after
     rebuilding the venv or upgrading the base Python.

Usage:  .venv\\Scripts\\python.exe scripts\\make_dev_launcher.py
Then:   .venv\\Scripts\\MOSLab.exe main.py --gui
"""

import ctypes
import shutil
import struct
import sys
from pathlib import Path

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
# 64-bit HANDLEs must be declared: ctypes defaults to 32-bit int returns and
# truncates the value (EndUpdateResourceW then fails with ERROR_INVALID_HANDLE)
kernel32.BeginUpdateResourceW.argtypes = [ctypes.c_wchar_p, ctypes.c_bool]
kernel32.BeginUpdateResourceW.restype = ctypes.c_void_p
kernel32.UpdateResourceW.argtypes = [ctypes.c_void_p, ctypes.c_void_p,
                                     ctypes.c_void_p, ctypes.c_ushort,
                                     ctypes.c_void_p, ctypes.c_uint]
kernel32.UpdateResourceW.restype = ctypes.c_bool
kernel32.EndUpdateResourceW.argtypes = [ctypes.c_void_p, ctypes.c_bool]
kernel32.EndUpdateResourceW.restype = ctypes.c_bool
kernel32.LoadLibraryExW.argtypes = [ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_uint]
kernel32.LoadLibraryExW.restype = ctypes.c_void_p
kernel32.FreeLibrary.argtypes = [ctypes.c_void_p]
kernel32.EnumResourceNamesW.argtypes = [ctypes.c_void_p, ctypes.c_void_p,
                                        ctypes.c_void_p, ctypes.c_long]
kernel32.EnumResourceNamesW.restype = ctypes.c_bool

ROOT = Path(__file__).resolve().parent.parent
ICO = ROOT / "moslab" / "resources" / "app.ico"
VENV = ROOT / ".venv"
DST = VENV / "Scripts" / "MOSLab.exe"


def base_pythonw() -> Path:
    """The full interpreter behind the venv, from pyvenv.cfg's home line."""
    cfg = VENV / "pyvenv.cfg"
    for line in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
        key, _, val = line.partition("=")
        if key.strip().lower() == "home":
            home = Path(val.strip())
            for name in ("pythonw.exe", "python.exe"):
                cand = home / name
                if cand.is_file():
                    return cand
    sys.exit("pyvenv.cfg has no usable home interpreter")

RT_ICON = 3
RT_GROUP_ICON = 14
LOAD_LIBRARY_AS_DATAFILE = 0x2


def build_group(dims: list[tuple[int, int]],
                planes_bits: list[tuple[int, int]],
                sizes: list[int]) -> bytes:
    """GRPICONDIR: like ICONDIR but each entry ends with a resource ID."""
    out = struct.pack("<HHH", 0, 1, len(dims))
    for i, ((w, h), (planes, bits), size) in enumerate(
            zip(dims, planes_bits, sizes), start=1):
        out += struct.pack("<BBBBHHIH",
                           w, h, 0, 0,      # real dimensions from the ICO header
                           planes, bits,    # from the original ICONDIRENTRY
                           size,            # bytesInRes
                           i)               # nID: RT_ICON resource id
    return out


def parse_ico_full(data: bytes) -> tuple[list[tuple[int, int]],
                                         list[tuple[int, int]],
                                         list[bytes]]:
    """(w,h) dims, (planes,bitcount) meta and raw image blobs per entry."""
    _, type_, count = struct.unpack_from("<HHH", data, 0)
    dims, meta, entries = [], [], []
    for i in range(count):
        off = 6 + 16 * i
        w, h, colors, res, planes, bits, size, offset = struct.unpack_from(
            "<BBBBHHII", data, off)
        dims.append((w, h))
        meta.append((planes or 1, bits or 32))
        entries.append(data[offset:offset + size])
    return dims, meta, entries


def enum_names(hmod, restype: int) -> list[tuple[int, int]]:
    """All integer resource names (name, lang) of a type in a datafile module."""
    found: list[tuple[int, int]] = []
    CB = ctypes.WINFUNCTYPE(ctypes.c_bool, *[ctypes.c_void_p] * 3,
                            ctypes.c_ushort, ctypes.c_long)
    def cb(hmod, type_p, name_p, lang, _param):
        ptr = name_p or 0
        if ptr >> 16 == 0:          # MAKEINTRESOURCE: loword is the id
            found.append((ptr & 0xFFFF, lang))
        return True
    kernel32.EnumResourceNamesW(hmod, ctypes.c_void_p(restype), CB(cb), 0)
    return found


def main() -> None:
    if not ICO.is_file():
        sys.exit(f"missing {ICO}")
    src = base_pythonw()
    if DST.exists():
        try:
            DST.unlink()
        except PermissionError:
            sys.exit(f"{DST.name} is running (or locked); stop it and re-run")
    shutil.copyfile(src, DST)

    ico_data = ICO.read_bytes()
    dims, meta, entries = parse_ico_full(ico_data)

    hupd = kernel32.BeginUpdateResourceW(str(DST), False)
    if not hupd:
        sys.exit(f"BeginUpdateResourceW failed: {ctypes.get_last_error()}")

    try:
        # discover the original python icon set: group id/lang and icon ids
        hmod = kernel32.LoadLibraryExW(str(DST), None, LOAD_LIBRARY_AS_DATAFILE)
        groups = enum_names(hmod, RT_GROUP_ICON) if hmod else []
        orig_icons = enum_names(hmod, RT_ICON) if hmod else []
        if hmod:
            kernel32.FreeLibrary(hmod)
        if len(groups) != 1:
            sys.exit(f"expected exactly one original icon group, got {groups}")

        # UpdateResourceW refuses to DELETE resources here (err 87 on this
        # pythonw.exe), so overwrite in place instead: the original 12
        # RT_ICON slots 1..12 become 1..7 brand entries (7 sizes) plus
        # harmless orphans 8..12 that the new group directory never cites.
        gid, glang = groups[0]
        for i, body in enumerate(entries, start=1):
            buf = ctypes.create_string_buffer(body, len(body))
            if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(RT_ICON),
                                            ctypes.c_void_p(i), glang,
                                            buf, len(body)):
                sys.exit(f"UpdateResourceW RT_ICON {i} failed: "
                         f"{ctypes.get_last_error()}")
        group = build_group(dims, meta, [len(e) for e in entries])
        buf = ctypes.create_string_buffer(group, len(group))
        if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(RT_GROUP_ICON),
                                        ctypes.c_void_p(gid), glang,
                                        buf, len(group)):
            sys.exit(f"UpdateResourceW RT_GROUP_ICON failed: "
                     f"{ctypes.get_last_error()}")
    finally:
        if not kernel32.EndUpdateResourceW(hupd, False):
            sys.exit(f"EndUpdateResourceW failed: {ctypes.get_last_error()}")

    # read back through a fresh datafile mapping
    hmod = kernel32.LoadLibraryExW(str(DST), None, LOAD_LIBRARY_AS_DATAFILE)
    icons = enum_names(hmod, RT_ICON) if hmod else []
    groups2 = enum_names(hmod, RT_GROUP_ICON) if hmod else []
    if hmod:
        kernel32.FreeLibrary(hmod)
    print(f"built {DST.name}: {len(entries)} brand icon entries, "
          f"originals={len(orig_icons)} slots, "
          f"readback RT_ICON={sorted(i for i, _ in icons)} "
          f"RT_GROUP_ICON={sorted(g for g, _ in groups2)}")
    print(f"launch: .venv\\Scripts\\{DST.name} main.py --gui")


if __name__ == "__main__":
    main()
