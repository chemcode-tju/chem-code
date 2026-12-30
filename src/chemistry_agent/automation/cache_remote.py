"""Private, content-addressed Slurm helper cache. Runs under isolated Linux Python."""

import hashlib
import os
import stat
import sys
import zlib


def cache_directory() -> int:
    """Anchor every new file under the account home. Never follow a redirected cache."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(os.path.expanduser("~"), flags)
    try:
        for name, forbidden in ((".cache", 0o022), ("chem-code", 0o077)):
            try:
                child = os.open(name, flags, dir_fd=directory)
            except FileNotFoundError:
                try:
                    os.mkdir(name, mode=0o700, dir_fd=directory)
                except FileExistsError:
                    pass
                child = os.open(name, flags, dir_fd=directory)
            os.close(directory)
            directory = child
            info = os.fstat(directory)
            if info.st_uid != os.getuid() or info.st_mode & forbidden:
                raise PermissionError("Private cache unavailable")
        return directory
    except BaseException:
        os.close(directory)
        raise


def cached(directory: int, digest: str) -> bytes:
    if directory == -1:
        return b""
    try:
        flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
        with os.fdopen(os.open(digest + ".py", flags, dir_fd=directory), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (
                info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 1048576
            ):
                return b""
            source = stream.read(1048577)
            return source if hashlib.sha256(source).hexdigest() == digest else b""
    except OSError:
        return b""


def store(directory: int, digest: str, source: bytes) -> None:
    """Concurrent publishers only ever expose complete bytes at the digest path."""
    if directory == -1:
        return
    temporary = "." + os.urandom(16).hex() + ".tmp"
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(source)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, digest + ".py", src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass
    except OSError:
        pass  # Read-only home or quota. The checked bytes still run from memory.


def load_program(loader: bytes, digest: str, length: int) -> bytes:
    try:
        directory = cache_directory()
    except OSError:
        directory = -1
    try:
        loader_id = hashlib.sha256(loader).hexdigest()
        if not cached(directory, loader_id):
            store(directory, loader_id, loader)
        source = cached(directory, digest)
        if source:
            print("H", end="", flush=True)
            return source
        print("M", end="", flush=True)
        source = zlib.decompress(sys.stdin.buffer.read(length))
        if hashlib.sha256(source).hexdigest() != digest:
            raise ValueError("Helper digest mismatch")
        store(directory, digest, source)
        return source
    finally:
        if directory != -1:
            os.close(directory)
