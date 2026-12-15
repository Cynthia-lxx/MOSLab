"""Network connection enumeration (plan-refs R3 B6, TaskExplorer WinSocket.cpp:
443-523 pattern): GetExtendedTcpTable / GetExtendedUdpTable with owner pid,
process names joined from the fast-tier snapshot.

Layouts verified empirically on Win11 24H2 (x64): rows start at offset 4 and
the buffer carries a few trailing slack bytes past dwNumEntries rows — the
entry count is authoritative, the reported size is not. Ports live in the
low 16 bits of their DWORD in network byte order.
"""

import ctypes
import socket
import struct

import ctypes.wintypes as wt

from moslab.core.errors import NotFoundError
from moslab.core.procs import snapshot

_iphlp = ctypes.WinDLL("iphlpapi", use_last_error=True)
_iphlp.GetExtendedTcpTable.restype = wt.ULONG
_iphlp.GetExtendedTcpTable.argtypes = (ctypes.c_void_p, ctypes.POINTER(wt.DWORD),
                                       wt.BOOL, wt.ULONG, wt.ULONG, wt.ULONG)
_iphlp.GetExtendedUdpTable.restype = wt.ULONG
_iphlp.GetExtendedUdpTable.argtypes = (ctypes.c_void_p, ctypes.POINTER(wt.DWORD),
                                       wt.BOOL, wt.ULONG, wt.ULONG, wt.ULONG)

AF_INET, AF_INET6 = 2, 23
TCP_TABLE_OWNER_PID_ALL = 5
UDP_TABLE_OWNER_PID = 1
_CAPPED = 1024

_TCP_STATES = {
    1: "CLOSED", 2: "LISTEN", 3: "SYN_SENT", 4: "SYN_RCVD", 5: "ESTABLISHED",
    6: "FIN_WAIT1", 7: "FIN_WAIT2", 8: "CLOSE_WAIT", 9: "CLOSING",
    10: "LAST_ACK", 11: "TIME_WAIT", 12: "DELETE_TCB",
}


def _query(fn, family, cls):
    """Two-call query pattern; returns the raw bytes written."""
    size = wt.DWORD(0)
    st = fn(None, ctypes.byref(size), False, family, cls, 0)
    if st != 122 and size.value == 0:   # ERROR_INSUFFICIENT_BUFFER expected
        raise NotFoundError("net_table", f"table probe failed status {st:#x}")
    buf = ctypes.create_string_buffer(size.value)
    st = fn(buf, ctypes.byref(size), False, family, cls, 0)
    if st != 0:
        raise NotFoundError("net_table", f"table read failed status {st:#x}")
    return buf.raw[:size.value]


def _port(raw4: bytes) -> int:
    """Low 16 bits of the DWORD, network byte order."""
    v = int.from_bytes(raw4, "little") & 0xFFFF
    return ((v & 0xFF) << 8) | (v >> 8)


def _addr_v4(raw4: bytes) -> str:
    return socket.inet_ntoa(raw4)   # already network byte order


def _addr_v6(raw16: bytes, scope: int) -> str:
    txt = socket.inet_ntop(AF_INET6, raw16)
    return f"[{txt}]%{scope}" if scope else f"[{txt}]"


def _name_map() -> dict:
    try:
        return {it["pid"]: it["name"] for it in snapshot()["items"]}
    except Exception:
        return {}


def _row_v4(raw: bytes, off: int) -> dict:
    return {
        "local": f"{_addr_v4(raw[off+4:off+8])}:{_port(raw[off+8:off+12])}",
        "remote": f"{_addr_v4(raw[off+12:off+16])}:{_port(raw[off+16:off+20])}",
        "pid": int.from_bytes(raw[off + 20:off + 24], "little"),
        "state": int.from_bytes(raw[off:off + 4], "little"),
    }


def connections() -> dict:
    """All IPv4/IPv6 TCP + UDP endpoints with owning pid and process name.
    Rows are capped; listeners show remote as 0.0.0.0:0."""
    names = _name_map()
    out = []
    for proto, fn, family, cls, stride in (
        ("TCP", _iphlp.GetExtendedTcpTable, AF_INET, TCP_TABLE_OWNER_PID_ALL, 24),
        ("TCP6", _iphlp.GetExtendedTcpTable, AF_INET6, TCP_TABLE_OWNER_PID_ALL, 56),
        ("UDP", _iphlp.GetExtendedUdpTable, AF_INET, UDP_TABLE_OWNER_PID, 12),
        ("UDP6", _iphlp.GetExtendedUdpTable, AF_INET6, UDP_TABLE_OWNER_PID, 28),
    ):
        try:
            raw = _query(fn, family, cls)
        except NotFoundError:
            continue   # family table unavailable — skip honestly
        n = min(int.from_bytes(raw[0:4], "little"), _CAPPED)
        for i in range(n):
            off = 4 + i * stride
            if off + stride > len(raw):
                break
            if proto in ("TCP", "TCP6"):
                if proto == "TCP":
                    r = _row_v4(raw, off)
                else:
                    r = {
                        "local": _addr_v6(raw[off:off + 16],
                                          int.from_bytes(raw[off + 16:off + 20], "little")),
                        "remote": _addr_v6(raw[off + 24:off + 40],
                                           int.from_bytes(raw[off + 40:off + 44], "little")),
                        "pid": int.from_bytes(raw[off + 52:off + 56], "little"),
                        "state": int.from_bytes(raw[off + 48:off + 52], "little"),
                    }
                r["proto"] = proto
                r["state"] = _TCP_STATES.get(r["state"], f"#{r['state']}")
            else:
                if proto == "UDP":
                    r = {"local": f"{_addr_v4(raw[off:off+4])}:{_port(raw[off+4:off+8])}",
                         "remote": "—",
                         "pid": int.from_bytes(raw[off + 8:off + 12], "little")}
                else:
                    r = {"local": _addr_v6(raw[off:off + 16],
                                           int.from_bytes(raw[off + 16:off + 20], "little")),
                         "remote": "—",
                         "pid": int.from_bytes(raw[off + 24:off + 28], "little")}
                r["proto"] = proto
                r["state"] = "—"
            r["name"] = names.get(r["pid"])
            out.append(r)
    out.sort(key=lambda r: (r["proto"] != "TCP", r["state"] != "ESTABLISHED", r["pid"]))
    return {"items": out, "total": len(out), "capped": len(out) >= _CAPPED}
