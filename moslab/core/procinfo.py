"""Process detail info (plan-refs R2, TaskExplorer refs-taskexplorer.md):
token view, GDI/USER object counters, remote environment via the PEB,
working-set classification + I/O meters, job object details.

All read-only, explicit-request tier (each is a single click's worth of
work, never batched into the fast tier). User-mode ctypes only; restricted
processes surface honest errors instead of empty results.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import struct

from moslab.core import procs, sync
from moslab.core.errors import NotFoundError

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)
_nt = ctypes.WinDLL("ntdll", use_last_error=True)
_adv = ctypes.WinDLL("advapi32", use_last_error=True)
_user = ctypes.WinDLL("user32", use_last_error=True)

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_VM_READ = 0x0010
PROCESS_DUP_HANDLE = 0x0040
TOKEN_QUERY = 0x0008

# kernel32 needs explicit argtypes on 64-bit or handles get truncated
_k32.OpenProcess.restype = wt.HANDLE
_k32.OpenProcess.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
_k32.ReadProcessMemory.argtypes = (wt.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                                   ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t))
_k32.GetProcessIoCounters.argtypes = (wt.HANDLE, ctypes.c_void_p)
_k32.K32GetProcessMemoryInfo.argtypes = (wt.HANDLE, ctypes.c_void_p, wt.DWORD)
_k32.CreateJobObjectW.restype = wt.HANDLE
_k32.CreateJobObjectW.argtypes = (ctypes.c_void_p, wt.LPCWSTR)
_k32.CloseHandle.argtypes = (wt.HANDLE,)
_k32.DuplicateHandle.argtypes = (wt.HANDLE, wt.HANDLE, wt.HANDLE,
                                 ctypes.POINTER(wt.HANDLE), wt.DWORD, wt.BOOL, wt.DWORD)
_k32.GetCurrentProcess.restype = wt.HANDLE
_k32.GetCurrentProcess.argtypes = ()
_k32.QueryInformationJobObject.argtypes = (wt.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                           wt.DWORD, ctypes.POINTER(wt.DWORD))
_k32.OpenThread.restype = wt.HANDLE
_k32.OpenThread.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
_k32.ResumeThread.argtypes = (wt.HANDLE,)
_nt.NtQueryInformationProcess.argtypes = (wt.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                          wt.ULONG, ctypes.POINTER(wt.ULONG))

_ProcessBasicInformation = 0
_ProcessWorkingSetWatch = 15
_ProcessWow64Information = 26

_INTEGRITY_NAMES = {
    0x0000: "Untrusted", 0x1000: "Low", 0x2000: "Medium", 0x2100: "Medium Plus",
    0x3000: "High", 0x4000: "System", 0x5000: "Protected",
}
_ELEVATION_NAMES = {1: "Default", 2: "Full", 3: "Limited"}
# GDI handle-table internal type codes, empirically verified on Win11 24H2:
# the type byte sits at GDICELL offset 12 (equals the handle's high byte,
# bits 16-23); created DC/region/bitmap/font/brush/pen all matched.
_GDI_TYPES = {
    0x01: "DC", 0x04: "Region", 0x05: "Bitmap", 0x06: "ClientObj",
    0x07: "Path", 0x08: "Palette", 0x09: "ColorSpace", 0x0A: "Font",
    0x10: "Brush", 0x30: "Pen", 0x31: "ExtPen",
}
_JOB_LIMIT_FLAGS = [
    (0x0001, "PerProcessUserTimeLimit"), (0x0002, "PerJobUserTimeLimit"),
    (0x0004, "ActiveProcessLimit"), (0x0008, "Affinity"),
    (0x0010, "PriorityClass"), (0x0020, "SchedulingClass"),
    (0x0040, "FileSize"), (0x0100, "ProcessMemory"),
    (0x0200, "JobMemory"), (0x0400, "DieOnException"),
    (0x0800, "BreakawayOK"), (0x1000, "SilentBreakaway"),
    (0x2000, "KillOnClose"), (0x4000, "SubsetAffinity"),
]


def _open(pid: int, access: int = PROCESS_QUERY_LIMITED_INFORMATION) -> int:
    h = _k32.OpenProcess(access, False, int(pid))
    if not h:
        raise NotFoundError("proc_not_found",
                            f"Process {pid} cannot be opened (exited or protected)")
    return h


# ---------------------------------------------------------------- token view

class _SID_AND_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wt.DWORD)]


class _TOKEN_GROUPS_Hdr(ctypes.Structure):
    _fields_ = [("GroupCount", wt.DWORD)]


class _LUID(ctypes.Structure):
    _fields_ = [("LowPart", wt.DWORD), ("HighPart", ctypes.c_long)]


_adv.OpenProcessToken.argtypes = (wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE))
_adv.GetTokenInformation.argtypes = (wt.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                     wt.DWORD, ctypes.POINTER(wt.DWORD))
_adv.LookupAccountSidW.argtypes = (wt.LPCWSTR, ctypes.c_void_p, wt.LPWSTR,
                                   ctypes.POINTER(wt.DWORD), wt.LPWSTR,
                                   ctypes.POINTER(wt.DWORD), ctypes.POINTER(wt.DWORD))
_adv.LookupPrivilegeNameW.argtypes = (wt.LPCWSTR, ctypes.c_void_p,
                                      wt.LPWSTR, ctypes.POINTER(wt.DWORD))
_adv.LookupPrivilegeNameW.restype = wt.BOOL


def _token_info(tok: int, cls: int):
    """Two-call GetTokenInformation pattern. Returns the ctypes buffer itself
    (not a bytes copy): SID pointers inside the struct point into it, so it
    must stay alive while those pointers are dereferenced."""
    n = wt.DWORD(0)
    _adv.GetTokenInformation(tok, cls, None, 0, ctypes.byref(n))
    if not n.value:
        raise OSError("empty")
    buf = ctypes.create_string_buffer(n.value)
    if not _adv.GetTokenInformation(tok, cls, buf, n.value, ctypes.byref(n)):
        raise OSError(ctypes.get_last_error())
    return buf


def _sid_name(sid_ptr: int) -> dict:
    name, dom = ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(256)
    ln, dln = wt.DWORD(256), wt.DWORD(256)
    use = wt.DWORD(0)
    ok = _adv.LookupAccountSidW(None, ctypes.c_void_p(sid_ptr), name, ctypes.byref(ln),
                                dom, ctypes.byref(dln), ctypes.byref(use))
    if not ok:
        return {"name": None, "domain": None}
    full = f"{dom.value}\\{name.value}" if dln.value else name.value
    return {"name": full, "domain": dom.value or None}


def _integrity(sid_ptr: int) -> str:
    cnt = ctypes.c_ubyte()
    _adv.GetSidSubAuthorityCount.argtypes = (ctypes.c_void_p,)
    _adv.GetSidSubAuthority.argtypes = (ctypes.c_void_p, wt.DWORD)
    _adv.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
    _adv.GetSidSubAuthority.restype = ctypes.POINTER(wt.DWORD)
    p_cnt = _adv.GetSidSubAuthorityCount(ctypes.c_void_p(sid_ptr))
    if not p_cnt:
        return "—"
    val = _adv.GetSidSubAuthority(ctypes.c_void_p(sid_ptr), p_cnt.contents.value - 1)
    if not val:
        return "—"
    rid = val.contents.value
    return f"0x{rid:04X} {_INTEGRITY_NAMES.get(rid, '')}".strip()


def token(pid: int) -> dict:
    """Token view (WinToken.cpp:263-436 pattern): integrity, elevation, UAC
    virtualization, UIAccess, session, groups and privileges — all via the
    GetTokenInformation family, zero privileges needed for same-user targets."""
    h = _open(pid)
    tok = wt.HANDLE()
    if not _adv.OpenProcessToken(h, TOKEN_QUERY, ctypes.byref(tok)):
        _k32.CloseHandle(h)
        raise NotFoundError("proc_not_found", f"Process {pid} token cannot be opened")
    try:
        out: dict = {"pid": pid}

        def q(cls: int) -> bytes | None:
            try:
                return _token_info(tok, cls)
            except Exception:
                return None

        raw = q(25)   # TokenIntegrityLevel
        if raw:
            sid = struct.unpack_from("<Q", raw)[0]
            out["integrity"] = _integrity(sid)
        raw = q(18)   # TokenElevationType
        if raw and len(raw) >= 4:
            out["elevationType"] = _ELEVATION_NAMES.get(
                struct.unpack_from("<I", raw)[0], "Unknown")
        raw = q(24)   # TokenVirtualizationEnabled
        if raw and len(raw) >= 4:
            out["virtualization"] = bool(struct.unpack_from("<I", raw)[0])
        raw = q(26)   # TokenUIAccess
        if raw and len(raw) >= 4:
            out["uiAccess"] = bool(struct.unpack_from("<I", raw)[0])
        raw = q(12)   # TokenSessionId
        if raw and len(raw) >= 4:
            out["session"] = struct.unpack_from("<I", raw)[0]

        raw = q(2)    # TokenGroups
        if raw:
            # entry stride 16 from offset 8 (count field, 4 pad, SID_AND_ATTRIBUTES);
            # the reported size can exceed count*16, so the count field caps a
            # bounded walk and implausible pointers stop it
            field = struct.unpack_from("<I", raw, 0)[0]
            max_n = min(field, (len(raw) - 8) // 16)
            groups = []
            for i in range(max_n):
                sid, attr = struct.unpack_from("<QI", raw, 8 + i * 16)
                if not sid or sid > 0xFFFFFFF00000000:
                    break
                entry = _sid_name(sid)
                entry["attributes"] = attr
                groups.append(entry)
            out["groups"] = groups
            out["groupsTruncated"] = field > len(groups)
        raw = q(3)    # TokenPrivileges
        if raw:
            # LUID_AND_ATTRIBUTES is 12 bytes aligned to 4: array starts right
            # after the count field (measured 4 + count*12 == buffer size)
            field = struct.unpack_from("<I", raw, 0)[0]
            max_n = min(field, (len(raw) - 4) // 12)
            privs = []
            name = ctypes.create_unicode_buffer(256)
            for i in range(max_n):
                lo, hi, attr = struct.unpack_from("<III", raw, 4 + i * 12)
                luid = _LUID(lo, hi)
                n = wt.DWORD(256)
                pname = _adv.LookupPrivilegeNameW(None, ctypes.byref(luid),
                                                  name, ctypes.byref(n))
                privs.append({"name": name.value if pname else None,
                              "attributes": attr})
            out["privileges"] = privs
            out["privilegesTruncated"] = field > len(privs)
        return out
    finally:
        _k32.CloseHandle(tok)
        _k32.CloseHandle(h)


# ---------------------------------------------------------------- GDI / USER objects

def gdi(pid: int) -> dict:
    """GDI/USER object counters (GetGuiResources, one call each). For the
    service's own process the PEB GdiSharedHandleTable yields a per-handle
    type histogram (cross-process reads of that table are not available;
    honest null for other pids)."""
    GR_GDIOBJECTS, GR_USEROBJECTS = 0, 1
    h = _open(pid)
    try:
        g = _user.GetGuiResources(h, GR_GDIOBJECTS)
        u = _user.GetGuiResources(h, GR_USEROBJECTS)
        out = {"pid": pid, "gdi": g, "user": u, "detail": None}
        if pid == os.getpid() and g:
            # the shared-handle-table walk reads memory: needs a VM_READ handle
            h2 = _k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                                  False, pid)
            if h2:
                try:
                    out["detail"] = _gdi_detail(h2)
                finally:
                    _k32.CloseHandle(h2)
        return out
    finally:
        _k32.CloseHandle(h)


def _gdi_detail(h: int) -> dict | None:
    """Own-process GDI handle type histogram. GdiSharedHandleTable is the
    process-shared table (16384 slots, 24-byte GDICELL on modern Windows),
    so the whole table is walked and filtered by owner pid. The internal
    type code sits in the single byte at entry offset 12 (equals the
    handle's high byte, bits 16-23; offset 14 holds only the base type —
    geometric pens read Brush there); the walked own-entry total is
    checked against GetGuiResources."""
    bi = _PROCESS_BASIC_INFORMATION()
    if _nt.NtQueryInformationProcess(h, _ProcessBasicInformation, ctypes.byref(bi),
                                     ctypes.sizeof(bi), None) != 0:
        return None
    peb = bi.PebBaseAddress
    table_ptr = ctypes.c_uint64()
    got = ctypes.c_size_t(0)
    if not _k32.ReadProcessMemory(h, ctypes.c_void_p(peb + 0xF8),
                                  ctypes.byref(table_ptr), 8, ctypes.byref(got)) or not table_ptr.value:
        return None
    expect = _user.GetGuiResources(h, 0)
    if not expect:
        return None
    my_pid = os.getpid()
    slots, stride = 16384, 24
    total_bytes = slots * stride
    raw = (ctypes.c_ubyte * total_bytes)()
    if not _k32.ReadProcessMemory(h, ctypes.c_void_p(table_ptr.value),
                                  raw, total_bytes, ctypes.byref(got)):
        return None
    types, mine = {}, 0
    for i in range(slots):
        base = i * stride
        wp = int.from_bytes(raw[base + 8:base + 10], "little")
        if wp != my_pid:
            continue
        wt = raw[base + 12]
        mine += 1
        if wt:
            types[wt] = types.get(wt, 0) + 1
    if mine != expect:
        return None
    return {"stride": stride,
            "types": [{"type": _GDI_TYPES.get(c, f"#{c:02X}"),
                       "code": c, "count": n}
                      for c, n in sorted(types.items(), key=lambda kv: -kv[1])]}


class _PROCESS_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [("ExitStatus", ctypes.c_void_p), ("PebBaseAddress", ctypes.c_void_p),
                ("AffinityMask", ctypes.c_void_p), ("BasePriority", ctypes.c_void_p),
                ("UniqueProcessId", ctypes.c_void_p), ("InheritedFromUniqueProcessId", ctypes.c_void_p)]


# ---------------------------------------------------------------- remote environment

def env(pid: int) -> dict:
    """Environment variables of another process (TaskExplorer
    PhGetProcessEnvironment pattern, phlib nativeprocess.c:2107-2220):
    PEB → ProcessParameters → Environment, block read via ReadProcessMemory.
    WOW64 targets go through PEB32 (authoritative for the 32-bit process)."""
    h = _open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ)
    try:
        wow64 = ctypes.c_void_p()
        is_wow = (_nt.NtQueryInformationProcess(h, _ProcessWow64Information,
                                                ctypes.byref(wow64), 8, None) == 0
                  and wow64.value)
        if is_wow:
            peb = wow64.value
            params_off, env_off = 0x10, 0x48
        else:
            bi = _PROCESS_BASIC_INFORMATION()
            if _nt.NtQueryInformationProcess(h, _ProcessBasicInformation,
                                             ctypes.byref(bi), ctypes.sizeof(bi), None) != 0:
                raise NotFoundError("proc_not_found", f"Process {pid} PEB unavailable")
            peb = bi.PebBaseAddress
            params_off, env_off = 0x20, 0x80
        params = ctypes.c_uint64()
        got = ctypes.c_size_t(0)
        ptr_bytes = 4 if is_wow else 8
        if not _k32.ReadProcessMemory(h, ctypes.c_void_p(peb + params_off),
                                      ctypes.byref(params), ptr_bytes,
                                      ctypes.byref(got)) or not params.value:
            raise NotFoundError("proc_not_found", f"Process {pid} ProcessParameters unreadable")
        env_ptr = ctypes.c_uint64()
        if not _k32.ReadProcessMemory(h, ctypes.c_void_p(params.value + env_off),
                                      ctypes.byref(env_ptr), ptr_bytes,
                                      ctypes.byref(got)) or not env_ptr.value:
            raise NotFoundError("proc_not_found", f"Process {pid} Environment unreadable")
        # Read the block: UTF-16 entries, each null-terminated, list ends with
        # an empty entry. Scanned in 4 KiB pages — the environment allocation
        # is followed by uncommitted memory and ReadProcessMemory fails whole
        # (no partial reads) when a larger chunk crosses into it, which would
        # zero out every cross-process read. Cap 1 MiB, version-independent.
        _ENV_CAP = 1024 * 1024
        page, raw = 4096, b""
        addr = env_ptr.value
        while len(raw) < _ENV_CAP:
            buf = ctypes.create_string_buffer(page)
            n = ctypes.c_size_t(0)
            if not _k32.ReadProcessMemory(h, ctypes.c_void_p(addr), buf, page,
                                          ctypes.byref(n)) or n.value == 0:
                break   # hit the allocation boundary: parse what we have
            raw += buf.raw[:n.value]
            addr += n.value
            if b"\x00\x00\x00\x00" in raw:
                break
        text = raw.decode("utf-16-le", errors="replace")
        end_found = b"\x00\x00\x00\x00" in raw
        items = []
        for entry in text.split("\x00"):
            if not entry:
                break   # empty entry = list end
            if len(items) >= 512:
                break
            if "=" in entry:
                k, _, v = entry.partition("=")
                items.append({"key": k, "value": v})
        return {"pid": pid, "wow64": bool(is_wow), "count": len(items),
                "truncated": not end_found and len(raw) >= _ENV_CAP,
                "items": items}
    finally:
        _k32.CloseHandle(h)


# ---------------------------------------------------------------- working-set classification + I/O

def wsmeters(pid: int) -> dict:
    """Memory/IO meters (WinProcess.cpp UpdateWsCounters pattern): page-level
    private/shared classification via ProcessWorkingSetWatch (heavy per the
    TaskExplorer note — manual trigger tier) + IO_COUNTERS + pool quotas."""
    h = _open(pid)
    try:
        out: dict = {"pid": pid}
        io = _IO_COUNTERS()
        if _k32.GetProcessIoCounters(h, ctypes.byref(io)):
            out["io"] = {"readBytes": io.ReadTransferCount, "writeBytes": io.WriteTransferCount,
                         "readOps": io.ReadOperationCount, "writeOps": io.WriteOperationCount,
                         "otherOps": io.OtherOperationCount}
        mc = _PROCESS_MEMORY_COUNTERS_EX()
        mc.cb = ctypes.sizeof(mc)
        if _k32.K32GetProcessMemoryInfo(h, ctypes.byref(mc), mc.cb):
            out["pools"] = {"paged": mc.QuotaPagedPoolUsage,
                            "nonPaged": mc.QuotaNonPagedPoolUsage,
                            "private": mc.PrivateUsage,
                            "pagefaults": mc.PageFaultCount}
        # ProcessWorkingSetWatch: NumberOfPages + ULONG_PTR blocks; the low
        # flag bits (Protection 0-4, ShareCount 5-7, Shared 8) are stable
        # across Win10/11 — later extensions only touch bits 9+.
        # This info class wants PROCESS_QUERY_INFORMATION, not the LIMITED variant.
        h2 = _k32.OpenProcess(0x0400, False, int(pid))
        buf, size, status = None, 1 * 1024 * 1024, 0
        try:
            for _ in range(5):
                buf = ctypes.create_string_buffer(size)
                ret = wt.ULONG()
                status = _nt.NtQueryInformationProcess(h2 or h, _ProcessWorkingSetWatch,
                                                       buf, size, ctypes.byref(ret))
                if status == 0 or status != 0xC0000004:   # not INFO_LENGTH_MISMATCH
                    break
                size *= 2
        finally:
            if h2:
                _k32.CloseHandle(h2)
        if status == 0:
            pages = struct.unpack_from("<Q", buf.raw, 0)[0]
            n = min(pages, (size - 8) // 8)
            private = shared = shareable = 0
            for i in range(n):
                flags = struct.unpack_from("<Q", buf.raw, 8 + i * 8)[0]
                share_count = (flags >> 5) & 0x7
                shared_bit = (flags >> 8) & 0x1
                if share_count == 0:
                    private += 1
                if shared_bit:
                    shareable += 1
                if share_count > 1:
                    shared += 1
            out["ws"] = {"total": n, "private": private * 4096,
                         "shared": shared * 4096, "shareable": shareable * 4096,
                         "pages": n}
        else:
            out["ws"] = None
            out["wsStatus"] = f"0x{status & 0xFFFFFFFF:08X}"
        return out
    finally:
        _k32.CloseHandle(h)


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint64) for n in
                ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                 "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class _PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
    _fields_ = [("cb", wt.DWORD), ("PageFaultCount", wt.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
                ("PrivateUsage", ctypes.c_size_t)]


# ---------------------------------------------------------------- job details

def jobinfo(pid: int) -> dict:
    """Job object details for a process (WinJob.cpp:123-147 pattern): the
    Job type index is anchored by creating a throwaway Job object of our own
    (type indexes are global per boot, never hard-coded), the target's Job
    handles are then matched by index + pid, duplicated and queried.
    Nesting (Win8+ multi-job membership) yields one entry per handle."""
    # anchor first: the table snapshot must be taken after the anchor Job
    # exists, otherwise our own handle is not in it yet
    jh = _k32.CreateJobObjectW(None, None)
    if not jh:
        raise NotFoundError("proc_not_found", "Job anchor creation failed")
    try:
        my_tag = jh & 0xFFFFFFFF
        raw = sync._query_buffer(64)
        if raw is None or len(raw) < 16:
            raise NotFoundError("proc_not_found", "Handle table scan returned empty")
        n_entries = (len(raw) - 16) // ctypes.sizeof(sync._HANDLE_ENTRY_EX)
        n_entries = min(int.from_bytes(raw[0:8], "little"), n_entries)
        arr = (sync._HANDLE_ENTRY_EX * n_entries).from_buffer_copy(raw, 16)
        me = os.getpid()
        idx = next((arr[i].type_idx for i in range(n_entries)
                    if arr[i].pid == me and arr[i].handle == my_tag), None)
    finally:
        _k32.CloseHandle(jh)
    if idx is None:
        return {"pid": pid, "jobs": [], "total": 0}
    jobs = [arr[i].handle for i in range(n_entries)
            if arr[i].pid == pid and arr[i].type_idx == idx][:8]
    if not jobs:
        return {"pid": pid, "jobs": [], "total": 0}

    try:
        src = _open(pid, PROCESS_DUP_HANDLE)
    except NotFoundError:
        # Job handles exist but the owner cannot be opened for handle
        # duplication (system/protected processes) — a normal observation
        return {"pid": pid, "jobs": [], "total": 0, "restricted": True}
    out = []
    try:
        for handle in jobs:
            dup = wt.HANDLE()
            if not _k32.DuplicateHandle(src, wt.HANDLE(handle), _k32.GetCurrentProcess(),
                                        ctypes.byref(dup), 0, False, 0x0002):
                continue   # DUPLICATE_SAME_ACCESS denied — honest skip
            try:
                try:
                    out.append(_job_query(dup.value, handle))
                except NotFoundError:
                    pass   # query denied on this handle — honest skip, keep the rest
            finally:
                _k32.CloseHandle(dup)
    finally:
        _k32.CloseHandle(src)
    return {"pid": pid, "jobs": out, "total": len(out)}


# Job extended-limit layout is parsed from the raw buffer in _job_query:
# the kernel accepts exactly 144 bytes on modern x64 builds and 152 on
# older ones, so fixed-size ctypes structs would mismatch one or the other.


def _job_query(hjob: int, orig_handle: int) -> dict:
    """Extended-limit query (class 9). The kernel answers with exactly 144
    bytes on current x64 builds — JOBOBJECT_BASIC_LIMIT_INFORMATION is 64
    bytes there, the obsolete SecurityLimit field is gone (verified by
    known-value roundtrip on Win11 24H2: PriorityClass reads NORMAL at 56,
    peak counters land at 128/136). Older layouts are 152 bytes; everything
    after SecurityLimit shifts by 8, so offsets are derived from the size
    that was accepted."""
    raw = None
    for size in (144, 152):
        buf = ctypes.create_string_buffer(size)
        if _k32.QueryInformationJobObject(wt.HANDLE(hjob), 9, buf, size, None):
            raw = buf.raw
            break
    if raw is None:
        raise NotFoundError("proc_not_found", "Job query failed")
    basic = size - 80     # 64 (modern) or 72 (older, with SecurityLimit)
    io = basic            # IO_COUNTERS: ReadTransferCount @ +24, WriteTransferCount @ +32

    def q64(off: int) -> int:
        return int.from_bytes(raw[off:off + 8], "little")

    flags = int.from_bytes(raw[16:20], "little")
    # member process list (JobObjectBasicProcessIdList = 3): the size probe
    # variant (NULL buffer) answers ERROR_BAD_LENGTH without the required
    # size, so a generous fixed buffer is used instead
    members: list[int] = []
    buf = ctypes.create_string_buffer(8 + 1024 * 8)
    if _k32.QueryInformationJobObject(wt.HANDLE(hjob), 3, buf,
                                      8 + 1024 * 8, None):
        cnt = struct.unpack_from("<I", buf.raw, 0)[0]
        members = [struct.unpack_from("<Q", buf.raw, 8 + i * 8)[0]
                   for i in range(min(cnt, 64))]
    name = sync._object_name_safe(hjob, 0.5)
    return {
        "handle": f"0x{orig_handle:X}",
        "name": name,
        "limitFlags": [nm for bit, nm in _JOB_LIMIT_FLAGS if flags & bit],
        "activeProcesses": int.from_bytes(raw[40:44], "little") if flags & 0x4 else None,
        "minWorkingSet": q64(24) or None,
        "maxWorkingSet": q64(32) or None,
        "priorityClass": int.from_bytes(raw[56:60], "little") if flags & 0x10 else None,
        "processMemoryLimit": q64(basic + 48) if flags & 0x100 else None,
        "jobMemoryLimit": q64(basic + 56) if flags & 0x200 else None,
        "peakProcessMemory": q64(basic + 64),
        "peakJobMemory": q64(basic + 72),
        "io": {"readBytes": q64(io + 24), "writeBytes": q64(io + 32)},
        "members": members,
        "killOnClose": bool(flags & 0x2000),
    }
