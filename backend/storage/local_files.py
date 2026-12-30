"""File operations relative to a pinned local directory on POSIX or Windows."""

import os
import stat
from pathlib import Path


def child_path(directory: Path, name: str) -> Path:
    """Reject drive switches, alternate streams and Win32 device aliases."""
    if (
        not name
        or name in {".", ".."}
        or Path(name).name != name
        or name.casefold() == "archive"
        or name.endswith((" ", "."))
        or any(char in name for char in "/\\:")
        or (os.name == "nt" and (
            os.path.isreserved(name) if hasattr(os.path, "isreserved") else Path(name).is_reserved()
        ))
    ):
        raise PermissionError("Invalid filename")
    return directory / name


def directory_stat(directory: int | Path) -> os.stat_result:
    if isinstance(directory, Path):
        return directory.lstat()
    return os.fstat(directory)


def child_stat(directory: int | Path, name: str) -> os.stat_result:
    if isinstance(directory, Path):
        info = child_path(directory, name).lstat()
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise PermissionError("Cannot follow a reparse point")
        return info
    return os.stat(name, dir_fd=directory, follow_symlinks=False)


def open_child(directory: int | Path, name: str) -> int:
    if isinstance(directory, Path):
        from chemistry_agent.storage.windows_files import open_regular_file

        return open_regular_file(child_path(directory, name))
    return os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)


def create_child(directory: int | Path, name: str) -> int:
    """Create a new binary file. Never replace an existing directory entry."""
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    if isinstance(directory, Path):
        return os.open(child_path(directory, name), flags | os.O_BINARY, 0o600)
    return os.open(name, flags | os.O_NOFOLLOW, 0o600, dir_fd=directory)


def remove_child(directory: int | Path, name: str) -> None:
    if isinstance(directory, Path):
        child_path(directory, name).unlink()
    else:
        os.unlink(name, dir_fd=directory)
