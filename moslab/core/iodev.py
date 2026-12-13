# -*- coding: utf-8 -*-
"""Devices & drivers lab core (MOS 5.1 + 5.3).

tree(parent_id, limit): one layer of the live PnP device tree via cfgmgr32
(CM_Get_Child / CM_Get_Sibling). The browser asks for the children of a node
on demand (dirtree-style lazy expansion), each layer capped. Node fields come
from CM_Get_Device_ID + CM_Get_DevNode_Registry_PropertyW (device description,
friendly name, class, service) and CM_Get_DevNode_Status (DN_STARTED /
DN_HAS_PROBLEM).

resources(): the "resources by connection" view through WMI —
Win32_AllocatedResource associations resolved against
Win32_IRQResource / Win32_PortResource / Win32_DeviceMemoryAddress. Only
actually-allocated resources show up, each tied to its owning device
(PnPDeviceID). Session-cached with a force flag: the COM query costs seconds.

kernel_modules(): the loaded kernel driver list via
ntdll!NtQuerySystemInformation(SystemModuleInformation). Empirically pinned on
x64: records stride = (size - header) // count, ImageSize at +24, the full
path string at +40 (NUL-terminated inside 256 bytes); ImageBase is zeroed by
the kernel for non-admin callers on current builds. Session-cached.

device_detail(iid): one node fully resolved — registry properties plus the
service ImagePath read from HKLM\\SYSTEM\\CurrentControlSet\\Services, and the
kernel-module name that matches the image (ties the tree to the module table).

Every cfgmgr32 call keeps a DEVINST handle-free (they are plain integers);
all ctypes calls set argtypes/restype.
"""
from __future__ import annotations

import ctypes
import re
import threading
import time
import winreg
from ctypes import wintypes

from moslab.core.errors import MoslabError, NotFoundError

cfgmgr32 = ctypes.WinDLL("cfgmgr32")
ntdll = ctypes.WinDLL("ntdll")

CM_LOCATE_DEVNODE_NORMAL = 0x00000000
ROOT_DEVICE_ID = "HTREE\\ROOT\\0"
CM_DRP_DEVICEDESC = 0x00000001
CM_DRP_SERVICE = 0x00000005
CM_DRP_CLASS = 0x00000008
CM_DRP_MFG = 0x0000000C
CM_DRP_FRIENDLYNAME = 0x0000000D
CM_DRP_LOCATION_INFORMATION = 0x0000000E
DN_STARTED = 0x00000008
DN_HAS_PROBLEM = 0x00000400
MAX_DEVICE_ID_LEN = 200
CR_SUCCESS = 0
CR_NO_SUCH_DEVNODE = 13

cfgmgr32.CM_Locate_DevNodeW.argtypes = (
    ctypes.POINTER(wintypes.DWORD), wintypes.LPCWSTR, wintypes.ULONG)
cfgmgr32.CM_Locate_DevNodeW.restype = ctypes.c_long
cfgmgr32.CM_Get_Child.argtypes = (
    ctypes.POINTER(wintypes.DWORD), wintypes.DWORD, wintypes.ULONG)
cfgmgr32.CM_Get_Child.restype = ctypes.c_long
cfgmgr32.CM_Get_Sibling.argtypes = (
    ctypes.POINTER(wintypes.DWORD), wintypes.DWORD, wintypes.ULONG)
cfgmgr32.CM_Get_Sibling.restype = ctypes.c_long
cfgmgr32.CM_Get_Device_IDW.argtypes = (
    wintypes.DWORD, wintypes.LPWSTR, wintypes.ULONG, wintypes.ULONG)
cfgmgr32.CM_Get_Device_IDW.restype = ctypes.c_long
cfgmgr32.CM_Get_DevNode_Status.argtypes = (
    ctypes.POINTER(wintypes.ULONG), wintypes.DWORD)
cfgmgr32.CM_Get_DevNode_Status.restype = ctypes.c_long
cfgmgr32.CM_Get_DevNode_Registry_PropertyW.argtypes = (
    wintypes.DWORD, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG),
    wintypes.LPVOID, ctypes.POINTER(wintypes.ULONG), wintypes.ULONG)
cfgmgr32.CM_Get_DevNode_Registry_PropertyW.restype = ctypes.c_long
ntdll.NtQuerySystemInformation.argtypes = (
    wintypes.ULONG, wintypes.LPVOID, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG))
ntdll.NtQuerySystemInformation.restype = ctypes.c_long

DRP_STR = {
    "desc": CM_DRP_DEVICEDESC,
    "service": CM_DRP_SERVICE,
    "cls": CM_DRP_CLASS,
    "mfg": CM_DRP_MFG,
    "friendly": CM_DRP_FRIENDLYNAME,
    "location": CM_DRP_LOCATION_INFORMATION,
}

# ------------------------------------------------------------- PnP device tree

def _dev_id(dn: int) -> str:
    buf = ctypes.create_unicode_buffer(MAX_DEVICE_ID_LEN + 1)
    if cfgmgr32.CM_Get_Device_IDW(dn, buf, len(buf), 0) != CR_SUCCESS:
        return ""
    return buf.value


def _drp_str(dn: int, prop: int) -> str:
    size = wintypes.ULONG(0)
    if cfgmgr32.CM_Get_DevNode_Registry_PropertyW(dn, prop, None, None, ctypes.byref(size), 0) != CR_SUCCESS:
        return ""
    buf = ctypes.create_string_buffer(size.value + 2)
    if cfgmgr32.CM_Get_DevNode_Registry_PropertyW(dn, prop, None, buf, ctypes.byref(size), 0) != CR_SUCCESS:
        return ""
    # REG_SZ / REG_EXPAND_SZ: UTF-16, NUL included in the reported length
    return buf.raw[:size.value].decode("utf-16-le", "replace").rstrip("\x00")


def _locate(iid: str) -> int:
    dn = wintypes.DWORD()
    st = cfgmgr32.CM_Locate_DevNodeW(ctypes.byref(dn), iid, CM_LOCATE_DEVNODE_NORMAL)
    if st != CR_SUCCESS:
        raise NotFoundError("The device node does not exist", {"iid": iid})
    return dn.value


def _node_info(dn: int, with_props: bool = False) -> dict:
    iid = _dev_id(dn)
    status = wintypes.ULONG()
    started = False
    has_problem = False
    if cfgmgr32.CM_Get_DevNode_Status(ctypes.byref(status), dn) == CR_SUCCESS:
        started = bool(status.value & DN_STARTED)
        has_problem = bool(status.value & DN_HAS_PROBLEM)
    child = wintypes.DWORD()
    has_children = cfgmgr32.CM_Get_Child(ctypes.byref(child), dn, 0) == CR_SUCCESS
    info = {
        "devinst": dn,
        "id": iid,
        "name": "",
        "cls": "",
        "service": "",
        "started": started,
        "has_problem": has_problem,
        "has_children": has_children,
    }
    friendly = _drp_str(dn, CM_DRP_FRIENDLYNAME)
    desc = _drp_str(dn, CM_DRP_DEVICEDESC)
    info["name"] = friendly or desc or iid.split("\\")[-1] or iid
    info["cls"] = _drp_str(dn, CM_DRP_CLASS)
    info["service"] = _drp_str(dn, CM_DRP_SERVICE)
    if with_props:
        info["desc"] = desc
        info["mfg"] = _drp_str(dn, CM_DRP_MFG)
        info["location"] = _drp_str(dn, CM_DRP_LOCATION_INFORMATION)
    return info


def _layer(parent: int, limit: int) -> dict:
    first = wintypes.DWORD()
    st = cfgmgr32.CM_Get_Child(ctypes.byref(first), parent, 0)
    if st == CR_NO_SUCH_DEVNODE:
        return {"items": [], "count": 0, "capped": False}
    if st != CR_SUCCESS:
        raise MoslabError("cm_enum_failed", f"CM_Get_Child failed (CR {st:#x})")
    items = []
    dn = first.value
    while True:
        items.append(_node_info(dn))
        dn_next = wintypes.DWORD()
        if cfgmgr32.CM_Get_Sibling(ctypes.byref(dn_next), dn, 0) != CR_SUCCESS:
            break
        dn = dn_next.value
        if len(items) >= limit:
            return {"items": items, "count": len(items), "capped": True}
    return {"items": items, "count": len(items), "capped": False}


def tree(parent_id: str | None = None, limit: int = 200) -> dict:
    if not 1 <= limit <= 500:
        raise MoslabError("bad_param", "limit must be 1-500")
    parent = _locate(parent_id) if parent_id else _locate(ROOT_DEVICE_ID)
    return _layer(parent, limit)


# ------------------------------------------------------------- resources (WMI)

_RES_LOCK = threading.Lock()
_RES_CACHE: dict | None = None


def _wmi_objects(wmi, cls: str) -> dict:
    out = {}
    for it in wmi.InstancesOf(cls):
        out[it.Path_.RelPath] = it
    return out


def _kind_of(cls_name: str) -> str:
    return {"Win32_IRQResource": "irq", "Win32_PortResource": "port",
            "Win32_DeviceMemoryAddress": "mem"}.get(cls_name, "")


def _parse_ref(ref: str) -> tuple[str, str]:
    # '\\HOST\root\cimv2:Win32_IRQResource.IRQNumber=4294967267' -> (cls, key)
    body = ref.split(":", 1)[1] if ":" in ref else ref
    cls_name = body.split(".", 1)[0]
    return cls_name, body


def resources(force: bool = False) -> dict:
    global _RES_CACHE
    with _RES_LOCK:
        if _RES_CACHE is not None and not force:
            return _RES_CACHE
        import win32com.client
        wmi = win32com.client.GetObject(r"winmgmts:\\.\root\cimv2")
        pool = {cls: _wmi_objects(wmi, cls)
                for cls in ("Win32_IRQResource", "Win32_PortResource", "Win32_DeviceMemoryAddress")}
        rows = []
        for assoc in wmi.InstancesOf("Win32_AllocatedResource"):
            ant = assoc.Properties_("Antecedent").Value
            dep = assoc.Properties_("Dependent").Value
            if not isinstance(ant, str) or not isinstance(dep, str):
                continue
            cls_name, key = _parse_ref(ant)
            kind = _kind_of(cls_name)
            obj = pool.get(cls_name, {}).get(key)
            if not kind or obj is None:
                continue
            m = re.search(r'DeviceID="([^"]+)"', dep)
            device = m.group(1) if m else ""
            if kind == "irq":
                # WMI reports message-signaled interrupts as a negative signed
                # int32 (-35 .. -5 observed); the interrupt number is its
                # magnitude, anything already positive stays as-is
                raw = int(obj.IRQNumber) & 0xFFFFFFFF
                irq = 0x100000000 - raw if raw >= 0x80000000 else raw
                rows.append({"kind": "irq", "value": irq,
                             "end": None, "device": device})
            else:
                rows.append({"kind": kind,
                             "value": int(obj.StartingAddress),
                             "end": int(obj.EndingAddress),
                             "device": device})
        rows.sort(key=lambda r: (r["kind"], r["value"]))
        _RES_CACHE = {
            "rows": rows,
            "count": len(rows),
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        return _RES_CACHE


# ------------------------------------------------------------- kernel modules

_MOD_LOCK = threading.Lock()
_MOD_CACHE: dict | None = None
SystemModuleInformation = 11
_HDR = 8


def kernel_modules(force: bool = False) -> dict:
    global _MOD_CACHE
    with _MOD_LOCK:
        if _MOD_CACHE is not None and not force:
            return _MOD_CACHE
        buf = ctypes.create_string_buffer(64 * 1024 * 1024)
        need = wintypes.ULONG()
        st = ntdll.NtQuerySystemInformation(SystemModuleInformation, buf, ctypes.sizeof(buf), ctypes.byref(need))
        if st != 0:
            raise MoslabError("mod_enum_failed",
                              f"NtQuerySystemInformation failed (NTSTATUS 0x{st & 0xFFFFFFFF:08X})")
        count = ctypes.cast(buf, ctypes.POINTER(wintypes.ULONG)).contents.value
        if count == 0:
            raise MoslabError("mod_enum_failed", "SystemModuleInformation returned empty")
        stride = (need.value - _HDR) // count
        items = []
        for i in range(count):
            rec = _HDR + i * stride
            size = int.from_bytes(buf[rec + 24: rec + 28], "little")
            raw = buf[rec + 40: rec + 40 + 256]
            name = raw.split(b"\x00", 1)[0].decode("utf-8", "replace")
            if not name:
                continue
            items.append({"name": name.rsplit("\\", 1)[-1],
                          "path": name,
                          "size": size})
        items.sort(key=lambda m: m["size"], reverse=True)
        _MOD_CACHE = {"items": items, "count": len(items), "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
        return _MOD_CACHE


# ------------------------------------------------------------- device detail

def device_detail(iid: str) -> dict:
    dn = _locate(iid)
    info = _node_info(dn, with_props=True)
    info["driver_path"] = ""
    if info["service"]:
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                rf"SYSTEM\CurrentControlSet\Services\{info['service']}") as k:
                val, _ = winreg.QueryValueEx(k, "ImagePath")
                info["driver_path"] = str(val)
        except OSError:
            pass
    mods = kernel_modules()
    match = ""
    if info["driver_path"]:
        base = info["driver_path"].rsplit("\\", 1)[-1].lower()
        for m in mods["items"]:
            if m["name"].lower() == base:
                match = m["name"]
                break
    info["driver_module"] = match
    return info
