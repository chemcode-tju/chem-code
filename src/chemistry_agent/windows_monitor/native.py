"""Minimal 64-bit Win32 bindings shared by native ARM64 and x64 tray clients."""

from __future__ import annotations

import ctypes as c
from ctypes import wintypes as w
from typing import Any

user = c.WinDLL("user32", use_last_error=True)
shell = c.WinDLL("shell32", use_last_error=True)
kernel = c.WinDLL("kernel32", use_last_error=True)
WindowProc = c.WINFUNCTYPE(c.c_ssize_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
WM_ICON = 0x8001
WM_SHOW = 0x8002
WM_CLOSE = 0x0010
WM_TIMER = 0x0113


class WindowClass(c.Structure):
    _fields_ = [
        ("style", w.UINT),
        ("proc", WindowProc),
        ("class_extra", c.c_int),
        ("window_extra", c.c_int),
        ("instance", w.HINSTANCE),
        ("icon", w.HICON),
        ("cursor", w.HANDLE),
        ("background", w.HBRUSH),
        ("menu", w.LPCWSTR),
        ("name", w.LPCWSTR),
    ]


class TrayIcon(c.Structure):
    _fields_ = [
        ("size", w.DWORD),
        ("window", w.HWND),
        ("identifier", w.UINT),
        ("flags", w.UINT),
        ("message", w.UINT),
        ("icon", w.HICON),
        ("tip", w.WCHAR * 128),
        ("state", w.DWORD),
        ("mask", w.DWORD),
        ("info", w.WCHAR * 256),
        ("version", w.UINT),
        ("title", w.WCHAR * 64),
        ("info_flags", w.DWORD),
        ("guid", c.c_byte * 16),
        ("balloon", w.HICON),
    ]


def bind(dll: Any, name: str, result: Any, *arguments: Any) -> Any:
    fn = getattr(dll, name)
    fn.argtypes, fn.restype = arguments, result
    return fn


instance = bind(kernel, "GetModuleHandleW", w.HMODULE, w.LPCWSTR)(None)
language = bind(kernel, "GetUserDefaultUILanguage", w.WORD)
register = bind(user, "RegisterClassW", w.WORD, c.POINTER(WindowClass))
create = bind(
    user,
    "CreateWindowExW",
    w.HWND,
    w.DWORD,
    w.LPCWSTR,
    w.LPCWSTR,
    w.DWORD,
    c.c_int,
    c.c_int,
    c.c_int,
    c.c_int,
    w.HWND,
    w.HMENU,
    w.HINSTANCE,
    c.c_void_p,
)
default = bind(user, "DefWindowProcW", c.c_ssize_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
post = bind(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
destroy = bind(user, "DestroyWindow", w.BOOL, w.HWND)
stop = bind(user, "PostQuitMessage", None, c.c_int)
find = bind(user, "FindWindowW", w.HWND, w.LPCWSTR, w.LPCWSTR)
set_timer = bind(user, "SetTimer", c.c_size_t, w.HWND, c.c_size_t, w.UINT, c.c_void_p)
kill_timer = bind(user, "KillTimer", w.BOOL, w.HWND, c.c_size_t)
register_message = bind(user, "RegisterWindowMessageW", w.UINT, w.LPCWSTR)
get = bind(user, "GetMessageW", c.c_int, c.POINTER(w.MSG), w.HWND, w.UINT, w.UINT)
translate = bind(user, "TranslateMessage", w.BOOL, c.POINTER(w.MSG))
dispatch = bind(user, "DispatchMessageW", c.c_ssize_t, c.POINTER(w.MSG))
notify = bind(shell, "Shell_NotifyIconW", w.BOOL, w.DWORD, c.POINTER(TrayIcon))
new_menu = bind(user, "CreatePopupMenu", w.HMENU)
append = bind(user, "AppendMenuW", w.BOOL, w.HMENU, w.UINT, c.c_size_t, w.LPCWSTR)
drop_menu = bind(user, "DestroyMenu", w.BOOL, w.HMENU)
foreground = bind(user, "SetForegroundWindow", w.BOOL, w.HWND)
cursor = bind(user, "GetCursorPos", w.BOOL, c.POINTER(w.POINT))
popup = bind(
    user,
    "TrackPopupMenu",
    w.UINT,
    w.HMENU,
    w.UINT,
    c.c_int,
    c.c_int,
    c.c_int,
    w.HWND,
    c.c_void_p,
)
alert = bind(user, "MessageBoxW", c.c_int, w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT)
create_icon = bind(
    user,
    "CreateIcon",
    w.HICON,
    w.HINSTANCE,
    c.c_int,
    c.c_int,
    c.c_ubyte,
    c.c_ubyte,
    c.c_void_p,
    c.c_void_p,
)
drop_icon = bind(user, "DestroyIcon", w.BOOL, w.HICON)
taskbar_created = register_message("TaskbarCreated")


def require(handle: int) -> int:
    if not handle:
        raise c.WinError(c.get_last_error())
    return handle


def pulse_icon() -> int:
    """White pulse on a teal disc, drawn at 2x so the taskbar can scale for DPI."""
    pixels = bytearray()
    points = [(4, 16), (10, 16), (13, 8), (19, 24), (22, 16), (28, 16)]
    for y in reversed(range(32)):
        for x in range(32):
            dx, dy = x + 0.5, y + 0.5
            radius = ((dx - 16) ** 2 + (dy - 16) ** 2) ** 0.5
            alpha = min(1.0, max(0.0, 16 - radius))
            distance = 32.0
            for (a, b), (u, v) in zip(points, points[1:], strict=False):
                u, v = u - a, v - b
                t = max(0, min(1, ((dx - a) * u + (dy - b) * v) / (u * u + v * v)))
                distance = min(distance, ((dx - a - t * u) ** 2 + (dy - b - t * v) ** 2) ** 0.5)
            white = min(1.0, max(0.0, 2.1 - distance))
            for channel in (124, 127, 7, 255):
                pixels.append(round(alpha * (channel + (255 - channel) * white)))
    return require(create_icon(instance, 32, 32, 1, 32, bytes(128), bytes(pixels)))
