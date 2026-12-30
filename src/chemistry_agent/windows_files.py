"""Pin a validated Windows directory while the local file browser uses its path."""

import ctypes
from collections.abc import Iterator
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path

kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.argtypes = [
    wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
    wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
]
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.GetFinalPathNameByHandleW.argtypes = [
    wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
]
kernel.GetFinalPathNameByHandleW.restype = wintypes.DWORD
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
kernel.CloseHandle.restype = wintypes.BOOL
INVALID_HANDLE = ctypes.c_void_p(-1).value


@contextmanager
def pinned_directory(path: Path) -> Iterator[Path]:
    """Disallow rename and deletion of the resolved directory and its ancestors."""
    handles = []
    buffer = ctypes.create_unicode_buffer(32768)
    try:
        for directory in [*reversed(path.parents), path]:
            handle = kernel.CreateFileW(
                str(directory), 0, 3, None, 3, 0x02000000, None
            )
            if handle == INVALID_HANDLE:
                raise ctypes.WinError(ctypes.get_last_error())
            handles.append(handle)
            size = kernel.GetFinalPathNameByHandleW(handle, buffer, len(buffer), 0)
            if not 0 < size < len(buffer):
                raise ctypes.WinError(ctypes.get_last_error())
            final = buffer.value.removeprefix("\\\\?\\")
            if Path(final) != directory:
                raise PermissionError("A directory has moved or been redirected.")
        yield path
    finally:
        for handle in reversed(handles):
            kernel.CloseHandle(handle)


def open_regular_file(path: Path) -> int:
    """Open the directory entry itself so a late reparse point cannot redirect the read."""
    import msvcrt
    import os
    import stat

    handle = kernel.CreateFileW(
        str(path), 0x80000000, 3, None, 3, 0x00200000, None
    )
    if handle == INVALID_HANDLE:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_file_attributes & 0x400:
            raise PermissionError("The file is a reparse point.")
        return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        kernel.CloseHandle(handle)
        raise
