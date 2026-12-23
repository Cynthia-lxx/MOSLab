# -*- coding: utf-8 -*-
"""Input & display lab core (MOS 5.6 + 5.7).

Four independent probes, one core module (the page keeps them as separate
render zones so the module can be split later):

rawinput session: a hidden message-only window thread registers the mouse and
keyboard as RIDEV_INPUTSINK raw-input sinks and turns WM_INPUT into ring-buffer
events (monotonic seq, deque capped). The page polls /rawinput/events with
?since= like the fs watch stream. SetCursorPos during the smoke test proves
the loop end to end.

hid(): GetRawInputDeviceList + RIDI_DEVICEINFO (buttons / keys / usage per
device) + RIDI_DEVICENAME, keyboard layout enumeration and the
GetSystemMetrics counters.

monitors(): EnumDisplayMonitors + GetMonitorInfoW (coords, primary flag) +
shcore GetDpiForMonitor (effective DPI) + EnumDisplaySettingsW mode list
(unique resolution x refresh) + the EDID block from the registry Device
Parameters (vendor code / product / serial / production week, read-only).

rdp(): GetSystemMetrics(SM_REMOTESESSION) + WTSEnumerateSessionsW +
WTSQuerySessionInformationW (client name / display) — the thin-client card.

Every failure path degrades to a neutral shape or raises a MoslabError with a
code the page can translate.
"""
from __future__ import annotations

import ctypes
import threading
import time
import winreg
from collections import deque
from ctypes import wintypes

from moslab.core.errors import MoslabError

user32 = ctypes.WinDLL("user32", use_last_error=True)

LRESULT = ctypes.c_ssize_t   # wintypes has no LRESULT on this Python
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shcore = None
try:
    shcore = ctypes.WinDLL("shcore")
except OSError:
    shcore = None
wtsapi = ctypes.WinDLL("wtsapi32", use_last_error=True)

# ---- shared constants / prototypes ----
HWND_MESSAGE = -3
WM_INPUT = 0x00FF
WM_QUIT = 0x0012
WM_DESTROY = 0x0002
RIDEV_INPUTSINK = 0x00000100
RIM_TYPEMOUSE = 0
RIM_TYPEKEYBOARD = 1
RID_INPUT = 0x10000003
RIDI_DEVICENAME = 0x20000007
RIDI_DEVICEINFO = 0x2000000B
SM_REMOTESESSION = 0x1000
SM_CMOUSEBUTTONS = 43

user32.RegisterClassW.argtypes = (ctypes.c_void_p,)
user32.CreateWindowExW.argtypes = (
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID)
user32.CreateWindowExW.restype = wintypes.HWND
user32.DefWindowProcW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
user32.DefWindowProcW.restype = LRESULT
user32.GetMessageW.argtypes = (
    ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT)
user32.GetMessageW.restype = wintypes.BOOL
user32.GetRawInputData.argtypes = (
    wintypes.HANDLE, wintypes.UINT, wintypes.LPVOID,
    ctypes.POINTER(wintypes.UINT), wintypes.UINT)
user32.GetRawInputData.restype = wintypes.UINT
user32.RegisterRawInputDevices.argtypes = (
    ctypes.c_void_p, wintypes.UINT, wintypes.UINT)
user32.RegisterRawInputDevices.restype = wintypes.BOOL
user32.GetRawInputDeviceList.argtypes = (
    wintypes.LPVOID, ctypes.POINTER(wintypes.UINT), wintypes.UINT)
user32.GetRawInputDeviceList.restype = wintypes.UINT
user32.GetRawInputDeviceInfoW.argtypes = (
    wintypes.HANDLE, wintypes.UINT, wintypes.LPVOID, ctypes.POINTER(wintypes.UINT))
user32.GetRawInputDeviceInfoW.restype = wintypes.UINT
user32.GetSystemMetrics.argtypes = (ctypes.c_int,)
user32.GetSystemMetrics.restype = ctypes.c_int
user32.GetKeyboardLayoutList.argtypes = (ctypes.c_int, ctypes.POINTER(wintypes.HANDLE))
user32.GetKeyboardLayoutList.restype = ctypes.c_int
user32.GetKeyboardLayoutNameW.argtypes = (wintypes.LPWSTR,)
user32.GetKeyboardLayoutNameW.restype = wintypes.BOOL
user32.SetCursorPos.argtypes = (ctypes.c_int, ctypes.c_int)
user32.SetCursorPos.restype = wintypes.BOOL
kernel32.GetLocaleInfoW.argtypes = (
    wintypes.LCID, wintypes.LCTYPE, wintypes.LPWSTR, ctypes.c_int)
kernel32.GetLocaleInfoW.restype = ctypes.c_int


class _WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", wintypes.UINT),
        ("lpfnWndProc", ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND,
                                           wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HICON),
        ("hCursor", ctypes.c_void_p),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
    ]


# ------------------------------------------------------------- raw input session

RAW_BUFFER_MAX = 4000
POLL_LIMIT_MAX = 1000

_MOUSE_BUTTON_BITS = {
    0x01: "left_down", 0x02: "left_up",
    0x04: "right_down", 0x08: "right_up",
    0x10: "middle_down", 0x20: "middle_up",
}

_KEY_MSG_NAMES = {
    0x0100: "key_down", 0x0101: "key_up",
    0x0102: "char", 0x0104: "sys_key_down", 0x0105: "sys_key_up",
}


class _RawInputSession:
    """Hidden message-only window pumping WM_INPUT into a ring buffer."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.buffer: deque = deque(maxlen=RAW_BUFFER_MAX)
        self.seq = 0
        self.thread = None
        self.thread_id = 0
        self.running = False
        self.started_ts = ""
        self.errors = 0
        self.counts = {"mouse_move": 0, "mouse_button": 0, "wheel": 0, "key": 0}

    def start(self) -> dict:
        with self.lock:
            if self.running:
                return self._state()
            self.buffer.clear()
            self.seq = 0
            self.errors = 0
            self.counts = {"mouse_move": 0, "mouse_button": 0, "wheel": 0, "key": 0}
            self.started_ts = time.strftime("%Y-%m-%dT%H:%M:%S")
            self.running = True
            ready = threading.Event()
            self.thread = threading.Thread(target=self._pump, args=(ready,), daemon=True)
            self.thread.start()
            if not ready.wait(timeout=5.0):
                self.running = False
                raise MoslabError("raw_window_failed",
                                  "The raw input window thread did not come up")
            return self._state()

    def stop(self) -> dict:
        with self.lock:
            if self.running and self.thread_id:
                ctypes.windll.user32.PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0)
                thr = self.thread
            else:
                thr = None
        if thr is not None:
            thr.join(timeout=3.0)
        with self.lock:
            self.running = False
            self.thread = None
            self.thread_id = 0
            return self._state()

    def _state(self) -> dict:
        return {
            "running": self.running,
            "seq": self.seq,
            "buffered": len(self.buffer),
            "total": sum(self.counts.values()),
            "counts": dict(self.counts),
            "errors": self.errors,
            "started": self.started_ts if self.running else "",
        }

    def state(self) -> dict:
        with self.lock:
            return self._state()

    def events_since(self, since: int, limit: int) -> dict:
        with self.lock:
            items = [e for e in self.buffer if e["seq"] > since]
            resync = since > 0 and self.seq - since > RAW_BUFFER_MAX
            trimmed = items[-limit:] if len(items) > limit else items
            return {
                "events": trimmed,
                "last_seq": self.seq,
                "resync": resync,
                "running": self.running,
                "counts": dict(self.counts),
            }

    # ---- the window thread ----

    def _pump(self, ready: threading.Event) -> None:
        try:
            self.thread_id = kernel32.GetCurrentThreadId()
            wnd_proc = ctypes.WINFUNCTYPE(
                LRESULT, wintypes.HWND, wintypes.UINT,
                wintypes.WPARAM, wintypes.LPARAM)(_on_wm_input)
            wc = _WNDCLASSW()
            wc.lpfnWndProc = wnd_proc
            wc.lpszClassName = "MOSLabRawInputWnd"
            wc.hInstance = kernel32.GetModuleHandleW(None)
            wc_ok = bool(user32.RegisterClassW(ctypes.byref(wc)))
            if not wc_ok and ctypes.get_last_error() != 1410:   # 1410: class already exists
                ready.set()
                return
            hwnd = user32.CreateWindowExW(
                0, wc.lpszClassName, "", 0, 0, 0, 0, 0,
                None, None, wc.hInstance, None)   # hidden top-level window:
                # message-only windows (HWND_MESSAGE) do not get WM_INPUT
            if not hwnd:
                ready.set()
                return
            # RAWINPUTDEVICE { usUsagePage(2) usUsage(2) dwFlags(4) hwndTarget(8) },
            # packed into DWORD elements: [page|usage<<16, flags, hwnd_lo, hwnd_hi]
            import sys as _sys
            devices = (ctypes.c_uint * 8)(0)
            def _rid(k: int, usage_page: int, usage: int) -> None:
                base = k * 4
                devices[base] = (usage_page & 0xFFFF) | ((usage & 0xFFFF) << 16)
                devices[base + 1] = RIDEV_INPUTSINK
                devices[base + 2] = hwnd & 0xFFFFFFFF
                devices[base + 3] = (hwnd >> 32) & 0xFFFFFFFF
            _rid(0, 0x01, 0x02)   # generic desktop / mouse
            _rid(1, 0x01, 0x06)   # generic desktop / keyboard
            g_window_hwnd[0] = hwnd
            g_session[0] = self
            if not user32.RegisterRawInputDevices(devices, 2, 16):
                ready.set()
                return
            ready.set()
            msg = wintypes.MSG()
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
            user32.DestroyWindow(hwnd)
        finally:
            g_session[0] = None
            g_window_hwnd[0] = None
            with self.lock:
                self.running = False

    def _ingest(self, ev: dict) -> None:
        with self.lock:
            if not self.running:
                return
            self.seq += 1
            ev["seq"] = self.seq
            self.buffer.append(ev)
            if ev["kind"] in self.counts:
                self.counts[ev["kind"]] += 1


g_session: list = [None]
g_window_hwnd: list = [None]


def _on_wm_input(hwnd, msg, wparam, lparam):
    if msg == WM_INPUT:
        sess = g_session[0]
        if sess is not None:
            try:
                _handle_raw(sess, lparam)
            except Exception:
                with sess.lock:
                    sess.errors += 1
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)
    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)


def _handle_raw(sess: "_RawInputSession", lparam: int) -> None:
    size = wintypes.UINT(0)
    if user32.GetRawInputData(wintypes.HANDLE(lparam), RID_INPUT, None,
                              ctypes.byref(size), 24) != 0 and size.value == 0:
        return
    buf = ctypes.create_string_buffer(size.value)
    n = user32.GetRawInputData(wintypes.HANDLE(lparam), RID_INPUT, buf,
                               ctypes.byref(size), 24)
    if n == 0xFFFFFFFF or n < 40:
        return
    dev_type = int.from_bytes(buf.raw[0:4], "little")
    ts = time.strftime("%Y-%m-%dT%H:%M:%S")
    if dev_type == RIM_TYPEMOUSE:
        us_flags = int.from_bytes(buf.raw[24:26], "little")
        button_flags = int.from_bytes(buf.raw[28:30], "little")
        button_data = int.from_bytes(buf.raw[30:32], "little")
        last_x = int.from_bytes(buf.raw[36:40], "little", signed=True)
        last_y = int.from_bytes(buf.raw[40:44], "little", signed=True)
        if button_flags & 0x400:   # wheel
            sess._ingest({"kind": "wheel", "ts": ts, "delta": button_data - 0x10000 if button_data > 0x7FFF else button_data,
                          "horizontal": bool(button_flags & 0x800)})
        elif button_flags:
            names = [_MOUSE_BUTTON_BITS[b] for b in _MOUSE_BUTTON_BITS if button_flags & b]
            if names:
                sess._ingest({"kind": "mouse_button", "ts": ts, "buttons": names})
        elif (last_x or last_y) and not (us_flags & 0x1):   # relative move
            sess._ingest({"kind": "mouse_move", "ts": ts, "dx": last_x, "dy": last_y})
    elif dev_type == RIM_TYPEKEYBOARD:
        vkey = int.from_bytes(buf.raw[30:32], "little")
        message = int.from_bytes(buf.raw[32:36], "little")
        make_code = int.from_bytes(buf.raw[24:26], "little")
        flags = int.from_bytes(buf.raw[26:28], "little")
        if vkey:
            sess._ingest({"kind": "key", "ts": ts,
                          "vkey": f"0x{vkey:02X}",
                          "msg": _KEY_MSG_NAMES.get(message, f"0x{message:04X}"),
                          "make": make_code, "extended": bool(flags & 0x01)})


_RAW_LOCK = threading.Lock()
_RAW = _RawInputSession()


def raw_start() -> dict:
    with _RAW_LOCK:
        return _RAW.start()


def raw_stop() -> dict:
    with _RAW_LOCK:
        return _RAW.stop()


def raw_state() -> dict:
    with _RAW_LOCK:
        return _RAW.state()


def raw_events(since: int = 0, limit: int = 500) -> dict:
    limit = max(1, min(limit, POLL_LIMIT_MAX))
    with _RAW_LOCK:
        return _RAW.events_since(since, limit)


# ------------------------------------------------------------- injection (SendInput)

MOUSEEVENTF_MOVE = 0x0001
KEYEVENTF_KEYUP = 0x0002
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
VK_F15 = 0x7E   # an inert key: no system shortcut and no text output binds it


class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_size_t)]


class _HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD),
                ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT), ("hi", _HARDWAREINPUT)]


class _INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


user32.SendInput.argtypes = (wintypes.UINT, ctypes.POINTER(_INPUT), ctypes.c_int)
user32.SendInput.restype = wintypes.UINT

_INJECT_LOCK = threading.Lock()


def _send_inputs(items: list) -> None:
    arr = (_INPUT * len(items))()
    for i, (dev_type, kwargs) in enumerate(items):
        arr[i].type = dev_type
        slot = arr[i].mi if dev_type == INPUT_MOUSE else arr[i].ki
        for name, value in kwargs.items():
            setattr(slot, name, value)
    sent = user32.SendInput(len(items), arr, ctypes.sizeof(_INPUT))
    if sent != len(items):
        raise MoslabError("inject_failed",
                          f"SendInput accepted {sent} of {len(items)} events")


def inject_move(dx: int = 1, dy: int = 0) -> dict:
    """Relative mouse move by (dx, dy) followed by the mirrored step, so the
    cursor ends where it started. The two WM_INPUT deltas appear in the raw
    input stream exactly like physical ones."""
    with _INJECT_LOCK:
        _send_inputs([
            (INPUT_MOUSE, {"dx": dx, "dy": dy, "dwFlags": MOUSEEVENTF_MOVE}),
            (INPUT_MOUSE, {"dx": -dx, "dy": -dy, "dwFlags": MOUSEEVENTF_MOVE}),
        ])
    return {"kind": "move", "dx": dx, "dy": dy, "injected": 2,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}


def inject_key(vkey: int = VK_F15) -> dict:
    """Key press + release of an inert vkey (F15 by default)."""
    if not 0x01 <= vkey <= 0xFE:
        raise MoslabError("inject_failed", f"vkey out of range: {vkey:#x}")
    with _INJECT_LOCK:
        _send_inputs([
            (INPUT_KEYBOARD, {"wVk": vkey, "dwFlags": 0}),
            (INPUT_KEYBOARD, {"wVk": vkey, "dwFlags": KEYEVENTF_KEYUP}),
        ])
    return {"kind": "key", "vkey": f"0x{vkey:02X}", "injected": 2,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}


# ------------------------------------------------------------- HID devices

_RIM_TYPE_NAMES = {0: "mouse", 1: "keyboard", 2: "hid"}
_KB_TYPE_NAMES = {2: "enhanced (101/102)", 3: "nokia 1050", 4: "nokia 9140", 7: "extended (84)"}


class _RAWINPUTDEVICELIST(ctypes.Structure):
    _fields_ = [("hDevice", wintypes.HANDLE), ("dwType", wintypes.DWORD)]


class _RID_DEVICE_INFO_MOUSE(ctypes.Structure):
    _fields_ = [("dwId", wintypes.DWORD), ("dwNumberOfButtons", wintypes.DWORD),
                ("dwSampleRate", wintypes.DWORD), ("fHasHorizontalWheel", wintypes.BOOL)]


class _RID_DEVICE_INFO_KEYBOARD(ctypes.Structure):
    _fields_ = [("dwType", wintypes.DWORD), ("dwSubType", wintypes.DWORD),
                ("dwKeyboardMode", wintypes.DWORD), ("dwNumberOfFunctionKeys", wintypes.DWORD),
                ("dwNumberOfIndicators", wintypes.DWORD), ("dwNumberOfKeysTotal", wintypes.DWORD)]


class _RID_DEVICE_INFO_HID(ctypes.Structure):
    _fields_ = [("dwVendorId", wintypes.DWORD), ("dwProductId", wintypes.DWORD),
                ("dwVersionNumber", wintypes.DWORD), ("usUsagePage", ctypes.c_ushort),
                ("usUsage", ctypes.c_ushort)]


class _RID_DEVICE_INFO(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [("mouse", _RID_DEVICE_INFO_MOUSE),
                    ("keyboard", _RID_DEVICE_INFO_KEYBOARD),
                    ("hid", _RID_DEVICE_INFO_HID)]
    _anonymous_ = ("u",)
    _fields_ = [("cbSize", wintypes.DWORD), ("dwType", wintypes.DWORD), ("u", _U)]


def hid() -> dict:
    count = wintypes.UINT(0)
    if user32.GetRawInputDeviceList(None, ctypes.byref(count),
                                    ctypes.sizeof(_RAWINPUTDEVICELIST)) != 0:
        raise MoslabError("hid_enum_failed", "GetRawInputDeviceList failed")
    n = count.value
    items: list = []
    if n:
        arr = (_RAWINPUTDEVICELIST * n)()
        if user32.GetRawInputDeviceList(arr, ctypes.byref(count),
                                        ctypes.sizeof(_RAWINPUTDEVICELIST)) == 0xFFFFFFFF:
            raise MoslabError("hid_enum_failed", "GetRawInputDeviceList failed")
        for it in arr:
            if not it.hDevice:
                continue
            info = {"type": _RIM_TYPE_NAMES.get(it.dwType, str(it.dwType))}
            size = wintypes.UINT(0)
            user32.GetRawInputDeviceInfoW(it.hDevice, RIDI_DEVICENAME, None, ctypes.byref(size))
            if size.value:
                name_buf = ctypes.create_unicode_buffer(size.value)
                user32.GetRawInputDeviceInfoW(it.hDevice, RIDI_DEVICENAME, name_buf, ctypes.byref(size))
                info["name"] = name_buf.value.replace("\\\\?\\", "")
            di = _RID_DEVICE_INFO()
            di.cbSize = ctypes.sizeof(di)
            got = wintypes.UINT(0)
            if user32.GetRawInputDeviceInfoW(it.hDevice, RIDI_DEVICEINFO,
                                             ctypes.byref(di), ctypes.byref(got)):
                if it.dwType == RIM_TYPEMOUSE:
                    info["buttons"] = di.mouse.dwNumberOfButtons
                    info["sample_hz"] = di.mouse.dwSampleRate
                    info["hwheel"] = bool(di.mouse.fHasHorizontalWheel)
                elif it.dwType == RIM_TYPEKEYBOARD:
                    info["keys_total"] = di.keyboard.dwNumberOfKeysTotal
                    info["func_keys"] = di.keyboard.dwNumberOfFunctionKeys
                    info["indicators"] = di.keyboard.dwNumberOfIndicators
                    info["subtype"] = _KB_TYPE_NAMES.get(di.keyboard.dwSubType, str(di.keyboard.dwSubType))
                else:
                    info["vid"] = f"0x{di.hid.dwVendorId:04X}"
                    info["pid"] = f"0x{di.hid.dwProductId:04X}"
                    info["usage"] = f"{di.hid.usUsagePage:04X}:{di.hid.usUsage:02X}"
            items.append(info)
    layouts = []
    count = user32.GetKeyboardLayoutList(0, None)
    if count:
        hkl = (wintypes.HANDLE * count)()
        got = user32.GetKeyboardLayoutList(count, hkl)
        seen = set()
        for h in hkl[:got]:
            lgid = (h >> 16) & 0xFFFF
            if not lgid or lgid in seen:
                continue
            seen.add(lgid)
            name = ctypes.create_unicode_buffer(128)
            LOCALE_SLANGUAGE = 0x2
            if kernel32.GetLocaleInfoW(lgid, LOCALE_SLANGUAGE, name, 128):
                layouts.append({"lgid": f"0x{lgid:04X}", "name": name.value})
    active = ctypes.create_unicode_buffer(16)
    user32.GetKeyboardLayoutNameW(active)
    return {
        "devices": items,
        "layouts": layouts,
        "active_layout": active.value,
        "mouse_buttons": user32.GetSystemMetrics(SM_CMOUSEBUTTONS),
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }


# ------------------------------------------------------------- monitors

_MONITOR_SEQ = iter(range(1, 1000))


def monitors() -> dict:
    found: list = []

    Monitorenumproc = ctypes.WINFUNCTYPE(
        wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC, ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

    class _MONITORINFOEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("rcMonitor", wintypes.RECT),
            ("rcWork", wintypes.RECT),
            ("dwFlags", wintypes.DWORD),
            ("szDevice", wintypes.WCHAR * 32),
        ]

    def _cb(hmon, hdc, rect, lparam):
        mi = _MONITORINFOEXW()
        mi.cbSize = ctypes.sizeof(mi)
        if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            found.append({"hmon": hmon, "info": mi})
        return True

    if not user32.EnumDisplayMonitors(None, None, Monitorenumproc(_cb), 0):
        raise MoslabError("monitor_enum_failed", "EnumDisplayMonitors failed")

    class _DISPLAY_DEVICEW(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("DeviceName", wintypes.WCHAR * 32),
                    ("DeviceString", wintypes.WCHAR * 128),
                    ("StateFlags", wintypes.DWORD),
                    ("DeviceID", wintypes.WCHAR * 128), ("DeviceKey", wintypes.WCHAR * 128)]

    class _DEVMODEW(ctypes.Structure):
        _fields_ = [
            ("dmDeviceName", wintypes.WCHAR * 32),
            ("dmSpecVersion", wintypes.WORD), ("dmDriverVersion", wintypes.WORD),
            ("dmSize", wintypes.WORD), ("dmDriverExtra", wintypes.WORD),
            ("dmFields", wintypes.DWORD),
            ("dmPositionX", wintypes.LONG), ("dmPositionY", wintypes.LONG),
            ("dmDisplayOrientation", wintypes.DWORD), ("dmDisplayFixedOutput", wintypes.DWORD),
            ("dmColor", ctypes.c_short), ("dmDuplex", ctypes.c_short),
            ("dmYResolution", ctypes.c_short), ("dmTTOption", ctypes.c_short),
            ("dmCollate", ctypes.c_short),
            ("dmFormName", wintypes.WCHAR * 32),
            ("dmLogPixels", wintypes.WORD), ("dmBitsPerPel", wintypes.DWORD),
            ("dmPelsWidth", wintypes.DWORD), ("dmPelsHeight", wintypes.DWORD),
            ("dmDisplayFlags", wintypes.DWORD), ("dmDisplayFrequency", wintypes.DWORD),
            ("dmICMMethod", wintypes.DWORD), ("dmICMIntent", wintypes.DWORD),
            ("dmMediaType", wintypes.DWORD), ("dmDitherType", wintypes.DWORD),
            ("dmReserved1", wintypes.DWORD), ("dmReserved2", wintypes.DWORD),
            ("dmPanningWidth", wintypes.DWORD), ("dmPanningHeight", wintypes.DWORD),
        ]

    out = []
    for entry in found:
        mi = entry["info"]
        dev_name = mi.szDevice
        mon = {
            "device": dev_name,
            "primary": bool(mi.dwFlags & 1),
            "left": mi.rcMonitor.left, "top": mi.rcMonitor.top,
            "right": mi.rcMonitor.right, "bottom": mi.rcMonitor.bottom,
            "width": mi.rcMonitor.right - mi.rcMonitor.left,
            "height": mi.rcMonitor.bottom - mi.rcMonitor.top,
        }
        if shcore is not None:
            dx = wintypes.UINT(); dy = wintypes.UINT()
            try:
                if shcore.GetDpiForMonitor(entry["hmon"], 0, ctypes.byref(dx), ctypes.byref(dy)) == 0:
                    mon["dpi_x"] = dx.value
                    mon["dpi_y"] = dy.value
            except Exception:
                pass
        # adapter description via EnumDisplayDevicesW
        dd = _DISPLAY_DEVICEW()
        dd.cb = ctypes.sizeof(dd)
        if user32.EnumDisplayDevicesW(dev_name, 0, ctypes.byref(dd), 0):
            mon["adapter"] = dd.DeviceString
        # current mode + unique mode list (capped)
        cur = _DEVMODEW()
        cur.dmSize = ctypes.sizeof(cur)
        if user32.EnumDisplaySettingsW(dev_name, 0xFFFFFFFF, ctypes.byref(cur)):  # ENUM_CURRENT_SETTINGS
            mon["current"] = {"w": cur.dmPelsWidth, "h": cur.dmPelsHeight,
                              "hz": cur.dmDisplayFrequency, "bpp": cur.dmBitsPerPel}
        seen = set()
        modes = []
        for i in range(400):
            dm = _DEVMODEW()
            dm.dmSize = ctypes.sizeof(dm)
            if not user32.EnumDisplaySettingsW(dev_name, i, ctypes.byref(dm)):
                break
            key = (dm.dmPelsWidth, dm.dmPelsHeight, dm.dmDisplayFrequency)
            if key not in seen and dm.dmBitsPerPel >= 32:
                seen.add(key)
                modes.append({"w": key[0], "h": key[1], "hz": key[2]})
            if len(modes) >= 120:
                break
        modes.sort(key=lambda m: (m["w"] * m["h"], m["hz"]), reverse=True)
        mon["modes"] = modes
        edid = _read_edid(dev_name)
        if edid:
            mon["edid"] = edid
        out.append(mon)
    out.sort(key=lambda m: (not m["primary"], m["left"], m["top"]))
    return {"items": out, "count": len(out),
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}


def _read_edid(device_name: str) -> dict:
    """The EDID block from HKLM\\...\\Enum\\<DeviceID>\\Device Parameters,
    decoded to the vendor code / product / serial / production week. The
    device id comes from EnumDisplayDevicesW (DISPLAY\\<model>\\<uid>)."""
    class _DISPLAY_DEVICEW(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("DeviceName", wintypes.WCHAR * 32),
                    ("DeviceString", wintypes.WCHAR * 128),
                    ("StateFlags", wintypes.DWORD),
                    ("DeviceID", wintypes.WCHAR * 128), ("DeviceKey", wintypes.WCHAR * 128)]
    dd = _DISPLAY_DEVICEW()
    dd.cb = ctypes.sizeof(dd)
    if not user32.EnumDisplayDevicesW(device_name, 0, ctypes.byref(dd), 0):
        return {}
    # the monitor DeviceID is "MONITOR\<model>\<instance>[_{class guid}]" but
    # the EDID lives under Enum\DISPLAY\<model>\<instance>
    did = dd.DeviceID.strip("\\")
    if did.upper().startswith("MONITOR\\"):
        did = "DISPLAY\\" + did[len("MONITOR\\"):]
    did = did.split("{")[0].rstrip("_")
    model = did.split("\\")[1] if did.upper().startswith("DISPLAY\\") else ""
    candidates = [did]
    if model:
        with_entries = []
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, rf"SYSTEM\CurrentControlSet\Enum\DISPLAY\{model}") as mk:
                for i in range(64):
                    try:
                        with_entries.append(rf"DISPLAY\{model}\{winreg.EnumKey(mk, i)}")
                    except OSError:
                        break
        except OSError:
            with_entries = []
        candidates = [did] + with_entries
    for candidate in candidates:
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                rf"SYSTEM\CurrentControlSet\Enum\{candidate}\Device Parameters") as k:
                edid, _ = winreg.QueryValueEx(k, "EDID")
        except OSError:
            continue
        if isinstance(edid, (bytes, bytearray)) and len(edid) >= 128:
            edid = bytes(edid)
            v = (edid[8] << 8) | edid[9]
            vendor = "".join(chr(((v >> s) & 0x1F) + 64) for s in (10, 5, 0))
            year = 1990 + edid[17]
            week = edid[16]
            return {
                "vendor": vendor,
                "product": int.from_bytes(edid[10:12], "little"),
                "serial32": int.from_bytes(edid[12:16], "little"),
                "week": week if 1 <= week <= 53 else None,
                "year": year if year > 1990 else None,
            }
    return {}


# ------------------------------------------------------------- RDP sessions

_WTS_STATE_NAMES = {
    0: "active", 1: "connected", 2: "connect_query", 3: "shadow",
    4: "disconnected", 5: "idle", 6: "listening", 7: "reset", 8: "down", 9: "init",
}


class _WTS_SESSION_INFOW(ctypes.Structure):
    _fields_ = [("SessionId", wintypes.DWORD), ("pWinStationName", wintypes.LPWSTR), ("State", wintypes.DWORD)]


wtsapi.WTSEnumerateSessionsW.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
    ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.DWORD))
wtsapi.WTSEnumerateSessionsW.restype = wintypes.BOOL
wtsapi.WTSQuerySessionInformationW.argtypes = (
    wintypes.HANDLE, wintypes.DWORD, ctypes.c_int,
    ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(wintypes.DWORD))
wtsapi.WTSQuerySessionInformationW.restype = wintypes.BOOL
wtsapi.WTSFreeMemory.argtypes = (wintypes.LPVOID,)


def rdp() -> dict:
    remote = bool(user32.GetSystemMetrics(SM_REMOTESESSION))
    sessions = []
    pbuf = ctypes.c_void_p()
    count = wintypes.DWORD(0)
    if wtsapi.WTSEnumerateSessionsW(None, 0, 1, ctypes.byref(pbuf), ctypes.byref(count)):
        arr = ctypes.cast(pbuf, ctypes.POINTER(_WTS_SESSION_INFOW))
        for i in range(count.value):
            s = arr[i]
            row = {"id": s.SessionId, "station": s.pWinStationName or "",
                   "state": _WTS_STATE_NAMES.get(s.State, str(s.State))}
            if s.State in (0, 1, 4):
                for info_id, field in ((10, "client"), (15, "display"), (5, "user"), (7, "domain")):
                    pstr = wintypes.LPWSTR()
                    got = wintypes.DWORD(0)
                    if wtsapi.WTSQuerySessionInformationW(None, s.SessionId, info_id,
                                                          ctypes.byref(pstr), ctypes.byref(got)) and pstr.value:
                        row[field] = pstr.value
                    wtsapi.WTSFreeMemory(pstr)
            sessions.append(row)
        wtsapi.WTSFreeMemory(pbuf)
    return {"remote": remote, "sessions": sessions,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S")}
