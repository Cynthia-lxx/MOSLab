"""Top-level window enumeration (plan-refs R3 B7, TaskExplorer WindowsAPI.cpp:
1914-1948 + WinWnd.cpp): EnumWindows + per-window class/title/rect/style,
pid and thread attribution, cloaked-state marking for UWP ghost windows.

Process names are joined from the fast-tier snapshot.
"""

import ctypes
import ctypes.wintypes as wt

from moslab.core.procs import snapshot

_user = ctypes.WinDLL("user32", use_last_error=True)
_dwm = ctypes.WinDLL("dwmapi", use_last_error=True)

_user.EnumWindows.argtypes = (ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM), wt.LPARAM)
_user.GetWindowThreadProcessId.argtypes = (wt.HWND, ctypes.POINTER(wt.DWORD))
_user.GetWindowTextW.argtypes = (wt.HWND, wt.LPWSTR, ctypes.c_int)
_user.GetClassNameW.argtypes = (wt.HWND, wt.LPWSTR, ctypes.c_int)
_user.IsWindowVisible.argtypes = (wt.HWND,)
_user.IsIconic.argtypes = (wt.HWND,)
_user.IsHungAppWindow.argtypes = (wt.HWND,)
_user.IsHungAppWindow.restype = wt.BOOL
_user.GetWindowRect.argtypes = (wt.HWND, ctypes.POINTER(wt.RECT))
_user.GetWindowLongW.argtypes = (wt.HWND, ctypes.c_int)
_dwm.DwmGetWindowAttribute.argtypes = (wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD)

GWL_STYLE, GWL_EXSTYLE = -16, -20
DWMWA_CLOAKED = 14
_CAPPED = 512

# style bits worth surfacing (user32 WS_* / WS_EX_*)
_STYLE_BITS = [
    (0x00C00000, "CAPTION"), (0x80000000, "POPUP"), (0x10000000, "VISIBLE"),
    (0x00200000, "MINIMIZEBOX"), (0x00020000, "MAXIMIZEBOX"),
    (0x00080000, "WS_THICKFRAME"), (0x00800000, "MINIMIZE"),
    (0x02000000, "CHILD"), (0x10000000, "CLIPSIBLINGS"),
]
_EXSTYLE_BITS = [
    (0x00000008, "TOPMOST"), (0x00000100, "WINDOWEDGE"), (0x00000080, "TOOLWINDOW"),
    (0x00000400, "TRANSPARENT"), (0x00080000, "LAYERED"), (0x00000020, "TRANSPARENT"),
]


def _flags(v: int, table) -> list:
    return [nm for bit, nm in table if v & bit]


def windows() -> dict:
    """All top-level windows with pid/cls/title/rect/style; cloaked windows
    (UWP ghosts, minimised-to-shell) are flagged, not filtered."""
    try:
        names = {it["pid"]: it["name"] for it in snapshot()["items"]}
    except Exception:
        names = {}
    items = []

    def on_window(hwnd, _lp):
        if len(items) >= _CAPPED:
            return False
        pid = wt.DWORD()
        tid = _user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        title = ctypes.create_unicode_buffer(256)
        _user.GetWindowTextW(hwnd, title, 256)
        cls = ctypes.create_unicode_buffer(256)
        _user.GetClassNameW(hwnd, cls, 256)
        rect = wt.RECT()
        ok_rect = _user.GetWindowRect(hwnd, ctypes.byref(rect))
        cloaked = wt.DWORD(0)
        _dwm.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(cloaked),
                                   ctypes.sizeof(cloaked))
        style = _user.GetWindowLongW(hwnd, GWL_STYLE) & 0xFFFFFFFF
        exstyle = _user.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
        items.append({
            "hwnd": f"0x{hwnd & 0xFFFFFFFF:X}",
            "pid": pid.value,
            "tid": tid,
            "name": names.get(pid.value),
            "title": title.value,
            "cls": cls.value,
            "visible": bool(_user.IsWindowVisible(hwnd)),
            "minimized": bool(_user.IsIconic(hwnd)),
            # UI-thread responsiveness (IsHungAppWindow): the not-responding
            # state = the UI thread stuck in a blocking wait (deadlock symptom,
            # the live counterpart of the WER hang archive)
            "hung": bool(_user.IsHungAppWindow(hwnd)),
            "rect": {"x": rect.left, "y": rect.top,
                     "w": rect.right - rect.left, "h": rect.bottom - rect.top}
                     if ok_rect else None,
            "style": f"0x{style:08X}",
            "styleFlags": _flags(style, _STYLE_BITS),
            "exStyle": f"0x{exstyle:08X}",
            "cloaked": bool(cloaked.value),
        })
        return True

    _user.EnumWindows(ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)(on_window), 0)
    return {"items": items, "total": len(items), "capped": len(items) >= _CAPPED}
