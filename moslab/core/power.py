# -*- coding: utf-8 -*-
"""Power management lab core (MOS 5.8).

status(): GetSystemPowerStatus — AC line state, battery flag / percent /
    remaining lifetime. The plain Win32 power status card.

capabilities(): CallNtPowerInformation(SystemPowerCapabilities) — the S1-S5
    support bits, the S0 low-power idle (modern standby) flag, hibernation
    file / fast startup presence, RTC wake level and battery reporting. This
    is the 5.8.1 hardware-problem live view (what sleep states the firmware
    actually offers).

timeouts(): the active scheme's sleep + display subgroups read back via
    PowerEnumerate(ACCESS_INDIVIDUAL_SETTING) with PowerReadFriendlyName and
    PowerReadACValueIndex / PowerReadDCValueIndex. Read-only. This is the
    plan's degraded replacement for the power request list: the request list
    is not reachable through any documented API (powercfg /requests needs
    elevation and has no public counterpart) and an exhaustive
    CallNtPowerInformation scan (all information classes x all reasonable
    buffer sizes, self-verified against a live PowerCreateRequest /
    PowerSetRequest request held by the probing process) never finds the
    requesting process, so the scheme-level view of "when the system will
    sleep / turn the display off" is shown instead.

schemes(): every registered scheme (PowerEnumerate ACCESS_SCHEME) with its
    friendly name and the active one marked via PowerGetActiveScheme.

Every ctypes call sets argtypes/restype (the 64-bit handle truncation lesson).
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt

from moslab.core.errors import MoslabError

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
powrprof = ctypes.WinDLL("powrprof", use_last_error=True)

ACCESS_SCHEME = 16
ACCESS_SUBGROUP = 17
ACCESS_INDIVIDUAL_SETTING = 18

# Subgroups of interest (settings subgroups documented in powrprof.h)
GUID_SLEEP_SUBGROUP = "238C9FA8-0AAD-41ED-83F4-97BE242C8F20"
GUID_VIDEO_SUBGROUP = "7516B95F-F776-4464-8C53-06167F40CC99"

kernel32.GetSystemPowerStatus.argtypes = (ctypes.c_void_p,)
kernel32.GetSystemPowerStatus.restype = wt.BOOL

powrprof.CallNtPowerInformation.argtypes = (
    wt.LONG, ctypes.c_void_p, wt.DWORD, ctypes.c_void_p, wt.DWORD)
powrprof.CallNtPowerInformation.restype = wt.LONG

powrprof.PowerEnumerate.argtypes = (
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, wt.DWORD,
    ctypes.c_void_p, ctypes.POINTER(wt.DWORD))
powrprof.PowerEnumerate.restype = wt.DWORD

powrprof.PowerGetActiveScheme.argtypes = (
    ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))
powrprof.PowerGetActiveScheme.restype = wt.DWORD

powrprof.PowerReadFriendlyName.argtypes = (
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    wt.LPWSTR, ctypes.POINTER(wt.DWORD))
powrprof.PowerReadFriendlyName.restype = wt.DWORD

powrprof.PowerReadACValueIndex.argtypes = (
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ctypes.POINTER(wt.DWORD))
powrprof.PowerReadACValueIndex.restype = wt.DWORD

powrprof.PowerReadDCValueIndex.argtypes = (
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ctypes.POINTER(wt.DWORD))
powrprof.PowerReadDCValueIndex.restype = wt.DWORD


class _GUID(ctypes.Structure):
    _fields_ = [("Data1", wt.DWORD), ("Data2", wt.WORD), ("Data3", wt.WORD),
                ("Data4", ctypes.c_ubyte * 8)]


def _guid_bytes(g: _GUID) -> str:
    """Format a _GUID struct into the canonical 32-hex-digit string."""
    return f"{g.Data1:08X}{g.Data2:04X}{g.Data3:04X}" + \
        "".join(f"{b:02X}" for b in g.Data4)


def _guid_from_str(s: str) -> _GUID:
    """Parse a canonical GUID string. The first three fields are written
    big-endian in the string form; Data4 is already byte-ordered."""
    hexs = s.strip("{}").replace("-", "")
    if len(hexs) != 32:
        raise ValueError(f"bad GUID string: {s!r}")
    b = bytes.fromhex(hexs)
    g = _GUID()
    g.Data1 = int.from_bytes(b[0:4], "big")
    g.Data2 = int.from_bytes(b[4:6], "big")
    g.Data3 = int.from_bytes(b[6:8], "big")
    for i in range(8):
        g.Data4[i] = b[8 + i]
    return g


def _enum_guids(scheme: _GUID | None, subgroup: _GUID | None,
                accessor: int, cap: int = 128) -> list[_GUID]:
    """PowerEnumerate walk: schemes (scheme=None, subgroup=None),
    subgroups of a scheme, or settings of a subgroup."""
    out: list[_GUID] = []
    for i in range(cap):
        size = wt.DWORD(16)
        buf = (ctypes.c_ubyte * 16)()
        rc = powrprof.PowerEnumerate(
            None,
            ctypes.byref(scheme) if scheme else None,
            ctypes.byref(subgroup) if subgroup else None,
            accessor, i, buf, ctypes.byref(size))
        if rc != 0:
            break
        g = _GUID()
        ctypes.memmove(ctypes.byref(g), buf, 16)
        out.append(g)
    return out


def _read_friendly(scheme: _GUID | None, subgroup: _GUID | None,
                   setting: _GUID | None) -> str | None:
    """PowerReadFriendlyName with a size probe first; None when not found."""
    s = ctypes.byref(scheme) if scheme else None
    g = ctypes.byref(subgroup) if subgroup else None
    v = ctypes.byref(setting) if setting else None
    size = wt.DWORD(0)
    powrprof.PowerReadFriendlyName(None, s, g, v, None, ctypes.byref(size))
    if size.value <= 2:
        return None
    sbuf = ctypes.create_unicode_buffer(size.value)
    if powrprof.PowerReadFriendlyName(None, s, g, v, sbuf, ctypes.byref(size)) != 0:
        return None
    return sbuf.value


def _active_scheme() -> _GUID | None:
    """PowerGetActiveScheme -> guid, or None. CoTaskMemFree on the way out."""
    p = ctypes.c_void_p()
    rc = powrprof.PowerGetActiveScheme(None, ctypes.byref(p))
    if rc != 0 or not p.value:
        return None
    g = _GUID.from_buffer_copy(ctypes.string_at(p.value, 16))
    ctypes.windll.ole32.CoTaskMemFree(p)
    return g


# ---------------------------------------------------------------- status

def status() -> dict:
    """GetSystemPowerStatus decoded (MOS 5.8 power state card)."""
    # SYSTEM_POWER_STATUS (winnt.h)
    buf = (ctypes.c_ubyte * 20)()
    if not kernel32.GetSystemPowerStatus(buf):
        raise MoslabError("power_status_failed",
                          f"GetSystemPowerStatus failed (err {ctypes.get_last_error()})")
    ac, flag, pct = buf[0], buf[1], buf[2]
    life = int.from_bytes(bytes(buf[4:8]), "little")      # BatteryLifeTime
    full = int.from_bytes(bytes(buf[8:12]), "little")     # BatteryFullLifeTime
    flags = []
    if flag & 0x80:
        flags.append("no_battery")
    else:
        if flag & 0x01:
            flags.append("high")
        if flag & 0x02:
            flags.append("low")
        if flag & 0x04:
            flags.append("critical")
        if flag & 0x08:
            flags.append("charging")
    return {
        "ac_online": None if ac == 255 else ac == 1,
        "battery_flag": flags if flag != 255 else ["unknown"],
        "battery_present": not (flag & 0x80),
        "battery_percent": None if pct == 255 else pct,
        "battery_life_seconds": None if life in (0xFFFFFFFF,) else life,
        "battery_full_life_seconds": None if full in (0xFFFFFFFF,) else full,
    }


# ---------------------------------------------------------------- capabilities

_POWER_STATE_NAMES = {
    0: "unspecified", 1: "s0", 2: "s1", 3: "s2", 4: "s3", 5: "s4",
    6: "s5", 7: "off", 8: "maximum",
}


def _power_state(v: int) -> str:
    return _POWER_STATE_NAMES.get(v, f"unknown({v})")


def capabilities() -> dict:
    """CallNtPowerInformation(SystemPowerCapabilities), layout from winnt.h."""
    class SYSTEM_POWER_CAPABILITIES(ctypes.Structure):
        _fields_ = [
            ("PowerButtonPresent", wt.BYTE), ("SleepButtonPresent", wt.BYTE),
            ("LidPresent", wt.BYTE),
            ("SystemS1", wt.BYTE), ("SystemS2", wt.BYTE), ("SystemS3", wt.BYTE),
            ("SystemS4", wt.BYTE), ("SystemS5", wt.BYTE),
            ("HiberFilePresent", wt.BYTE), ("FullWake", wt.BYTE),
            ("VideoDimPresent", wt.BYTE), ("ApmPresent", wt.BYTE),
            ("UpsPresent", wt.BYTE), ("ThermalControl", wt.BYTE),
            ("ProcessorThrottle", wt.BYTE),
            ("ProcessorMinThrottle", wt.BYTE), ("ProcessorMaxThrottle", wt.BYTE),
            ("FastSystemS4", wt.BYTE), ("Hiberboot", wt.BYTE),
            ("WakeAlarmPresent", wt.BYTE), ("AoAc", wt.BYTE),
            ("DiskSpinDown", wt.BYTE),
            ("HiberFileType", wt.BYTE), ("AoAcConnectivitySupported", wt.BYTE),
            ("spare3", wt.BYTE * 6),
            ("SystemBatteriesPresent", wt.BYTE), ("BatteriesAreShortTerm", wt.BYTE),
            ("BatteryScale", wt.ULONG * 6),  # 3 x {Granularity, Capacity}
            ("AcOnLineWake", wt.BYTE), ("SoftLidWake", wt.BYTE),
            ("RtcWake", wt.BYTE), ("MinDeviceWakeState", wt.BYTE),
            ("DefaultLowLatencyWake", wt.BYTE),
        ]

    # The kernel-side capability block is larger than the 61-byte user-mode
    # struct (CallNtPowerInformation rejects 64 bytes with STATUS_BUFFER_TOO_
    # SMALL); probe with a generous buffer and copy out the documented part.
    buf = (ctypes.c_ubyte * 128)()
    st = powrprof.CallNtPowerInformation(4, None, 0, buf, len(buf))
    if st != 0:
        raise MoslabError(
            "power_caps_failed",
            f"CallNtPowerInformation(SystemPowerCapabilities) failed "
            f"(NTSTATUS 0x{st & 0xFFFFFFFF:08X})")
    cap = SYSTEM_POWER_CAPABILITIES()
    ctypes.memmove(ctypes.byref(cap), buf, ctypes.sizeof(cap))
    return {
        "power_button": bool(cap.PowerButtonPresent),
        "sleep_button": bool(cap.SleepButtonPresent),
        "lid_present": bool(cap.LidPresent),
        "sleep_states": {
            "s1": bool(cap.SystemS1), "s2": bool(cap.SystemS2),
            "s3": bool(cap.SystemS3), "s4": bool(cap.SystemS4),
            "s5": bool(cap.SystemS5),
        },
        "s0_idle": bool(cap.AoAc),
        "s0_idle_connected": bool(cap.AoAcConnectivitySupported),
        "hiber_file": bool(cap.HiberFilePresent),
        "fast_startup": bool(cap.Hiberboot),
        "fast_system_s4": bool(cap.FastSystemS4),
        "full_wake": bool(cap.FullWake),
        "video_dim": bool(cap.VideoDimPresent),
        "apm": bool(cap.ApmPresent),
        "ups": bool(cap.UpsPresent),
        "thermal_control": bool(cap.ThermalControl),
        "processor_throttle": bool(cap.ProcessorThrottle),
        "processor_throttle_min": cap.ProcessorMinThrottle,
        "processor_throttle_max": cap.ProcessorMaxThrottle,
        "wake_alarm": bool(cap.WakeAlarmPresent),
        "disk_spin_down": bool(cap.DiskSpinDown),
        "batteries_present": bool(cap.SystemBatteriesPresent),
        "wake_states": {
            "ac_online": _power_state(cap.AcOnLineWake),
            "soft_lid": _power_state(cap.SoftLidWake),
            "rtc": _power_state(cap.RtcWake),
            "min_device": _power_state(cap.MinDeviceWakeState),
            "default_low_latency": _power_state(cap.DefaultLowLatencyWake),
        },
    }


# ---------------------------------------------------------------- timeouts

def _subgroup_settings(scheme: _GUID, subgroup: _GUID) -> list[dict]:
    """Enumerate one subgroup's settings with friendly name + AC/DC values."""
    out = []
    for sg in _enum_guids(scheme, subgroup, ACCESS_INDIVIDUAL_SETTING):
        idx_ac = wt.DWORD(0)
        idx_dc = wt.DWORD(0)
        rc_ac = powrprof.PowerReadACValueIndex(
            None, ctypes.byref(scheme), ctypes.byref(subgroup),
            ctypes.byref(sg), ctypes.byref(idx_ac))
        rc_dc = powrprof.PowerReadDCValueIndex(
            None, ctypes.byref(scheme), ctypes.byref(subgroup),
            ctypes.byref(sg), ctypes.byref(idx_dc))
        out.append({
            "guid": _guid_bytes(sg),
            "name": _read_friendly(scheme, subgroup, sg),
            "ac": idx_ac.value if rc_ac == 0 else None,
            "dc": idx_dc.value if rc_dc == 0 else None,
        })
    return out


def _subgroup(guid_str: str) -> _GUID:
    return _guid_from_str(guid_str)


def timeouts() -> dict:
    """Active scheme's sleep + display subgroup settings (read-only)."""
    scheme = _active_scheme()
    if scheme is None:
        raise MoslabError("power_scheme_failed", "PowerGetActiveScheme failed")
    return {
        "scheme_guid": _guid_bytes(scheme),
        "scheme_name": _read_friendly(scheme, None, None),
        "sleep": _subgroup_settings(scheme, _subgroup(GUID_SLEEP_SUBGROUP)),
        "display": _subgroup_settings(scheme, _subgroup(GUID_VIDEO_SUBGROUP)),
    }


# ---------------------------------------------------------------- schemes

def schemes() -> dict:
    """All schemes + the active one (read-only)."""
    found = _enum_guids(None, None, ACCESS_SCHEME)
    active = _active_scheme()
    items = [{
        "guid": _guid_bytes(g),
        "name": _read_friendly(g, None, None),
        "active": active is not None and _guid_bytes(g) == _guid_bytes(active),
    } for g in found]
    return {"count": len(items), "items": items}
