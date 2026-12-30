"""Pinned local directories, per-session contents and owned attachments."""

import asyncio
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path, PurePosixPath, PureWindowsPath
from uuid import UUID

from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.filesystems.base import (
    TrajectoryVersion,
    checked_path,
    inside,
    read_limit,
    regular_file,
    visible_name,
)


@contextmanager
def open_directory(root: Path, path: PurePosixPath) -> Iterator[int | Path]:
    """Walk from an open root without following symlinks introduced after validation."""
    if os.name == "nt":
        from chemistry_agent.storage.windows_files import pinned_directory

        with pinned_directory(root.joinpath(*path.parts)) as directory:
            yield directory
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptor = os.open(root, flags)
    try:
        for part in path.parts:
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        yield descriptor
    finally:
        os.close(descriptor)


class LocalFilesystem:
    def __init__(self, workspace: Path | None = None, *, follow_links: bool = True) -> None:
        self.workspace = workspace
        self.follow_links = follow_links and workspace is None

    async def root(self, path: str, *, allow_missing: bool = False) -> Path:
        if self.workspace is not None:
            if path or await asyncio.to_thread(self.workspace.is_symlink):
                raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
            return self.workspace
        home = Path.home()
        requested = (
            str(home)
            if path in {"", "~"}
            else (str(home / path[2:]) if path.startswith("~/") else path)
        )
        self.check_local_root(Path(requested))
        resolved = await asyncio.to_thread(Path(requested).resolve, strict=not allow_missing)
        self.check_local_root(resolved)
        return resolved

    @staticmethod
    def check_local_root(path: Path) -> None:
        if os.name == "nt":
            if not path.is_absolute() or len(path.drive) != 2:
                raise AgentError("browser_path_invalid", "请选择本机磁盘上的绝对路径。", 403)
            checked_path(PurePosixPath(*path.parts[1:]).as_posix())
        else:
            checked_path(str(path), absolute=True)

    def target(self, root: Path, path: PurePosixPath) -> Path:
        if os.name == "nt" and any(
            PureWindowsPath(part).name != part or ":" in part or part.endswith((" ", "."))
            for part in path.parts
        ):
            raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
        candidate = root.joinpath(*path.parts)
        # A session's live directory may be absent until its first run.
        if candidate == root and self.workspace is not None and not root.exists():
            return root
        target = candidate.resolve(strict=True)
        inside(root, target)
        if not self.follow_links and candidate != target:
            raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
        return target

    def list_entries(
        self, root: Path, path: PurePosixPath, follow_links: bool, directories_only: bool
    ) -> list[dict]:
        target = self.target(root, path)
        if self.workspace == target and not target.exists():
            return []
        entries = []
        with (
            open_directory(root, target.relative_to(root)) as directory,
            os.scandir(directory) as children,
        ):
            for child in children:
                if not visible_name(child.name):
                    continue
                try:
                    is_link = child.is_symlink() or (
                        os.name == "nt" and Path(child.path).is_junction()
                    )
                    if is_link:
                        if not self.follow_links or not follow_links:
                            continue
                        self.target(root, path / child.name)
                    if child.is_dir():
                        kind = "directory"
                    elif not directories_only and child.is_file():
                        kind = "file"
                    else:
                        continue
                    metadata = child.stat(follow_symlinks=True) if kind == "file" else None
                except (OSError, RuntimeError, AgentError):
                    continue
                entry = {"name": child.name, "kind": kind, "size": None}
                if metadata is not None:
                    entry.update(size=metadata.st_size, mtime=metadata.st_mtime)
                entries.append(entry)
        return entries

    async def entries(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        *,
        follow_links: bool = True,
        directories_only: bool = False,
    ) -> list[dict]:
        return await asyncio.to_thread(
            self.list_entries, Path(root), path, follow_links, directories_only
        )

    async def mkdir(self, root: PurePosixPath, name: str) -> None:
        def create() -> None:
            with open_directory(Path(root), PurePosixPath()) as parent:
                if isinstance(parent, Path):
                    if ":" in name or name.endswith((" ", ".")):
                        raise AgentError(
                            "directory_invalid", "文件夹名称不能包含冒号或尾随空格和点。", 422
                        )
                    (parent / name).mkdir()
                else:
                    os.mkdir(name, dir_fd=parent)

        await asyncio.to_thread(create)

    async def folder_exists(self, root: PurePosixPath) -> bool:
        try:
            info = await asyncio.to_thread(Path(root).stat)
        except FileNotFoundError:
            return False
        if not stat.S_ISDIR(info.st_mode):
            raise AgentError("directory_invalid", "请选择文件夹", 422)
        return True

    @contextmanager
    def open_file(self, root: Path, path: PurePosixPath) -> Iterator:
        target = self.target(root, path)
        if target == root:
            raise regular_file()
        with open_directory(root, target.parent.relative_to(root)) as directory:
            if isinstance(directory, Path):
                if not stat.S_ISREG(target.lstat().st_mode):
                    raise regular_file()
                from chemistry_agent.storage.windows_files import open_regular_file

                descriptor = open_regular_file(target)
            else:
                entry = os.stat(target.name, dir_fd=directory, follow_symlinks=False)
                if not stat.S_ISREG(entry.st_mode):
                    raise regular_file()
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                descriptor = os.open(target.name, flags, dir_fd=directory)
        with os.fdopen(descriptor, "rb") as reader:
            metadata = os.fstat(reader.fileno())
            if not stat.S_ISREG(metadata.st_mode):
                raise regular_file()
            yield reader, metadata

    def read_bytes(
        self, root: Path, path: PurePosixPath, limit: int, full: bool, offset: int
    ) -> tuple[int, bytes]:
        with self.open_file(root, path) as (reader, metadata):
            read_limit(metadata.st_size, limit, full)
            reader.seek(offset)
            data = reader.read(limit + int(full))
            read_limit(len(data), limit, full)
            return metadata.st_size, data

    async def read(
        self, root: PurePosixPath, path: PurePosixPath, limit: int, *, full: bool, offset: int = 0
    ) -> tuple[int, bytes]:
        return await asyncio.to_thread(self.read_bytes, Path(root), path, limit, full, offset)

    def trajectory_bytes(
        self, root: Path, path: PurePosixPath, offset: int, limit: int, snapshot: str | None
    ) -> tuple[int, str, bytes]:
        strict = path.suffix.lower() == ".traj"

        def version(info: os.stat_result) -> TrajectoryVersion:
            return TrajectoryVersion(info.st_size, (info.st_dev, info.st_ino), (info.st_mtime_ns,))

        with self.open_file(root, path) as (reader, metadata):
            size, token = version(metadata).token(snapshot, strict=strict)
            reader.seek(offset)
            data = reader.read(min(limit, max(0, size - offset)))
            version(os.fstat(reader.fileno())).token(token, strict=strict)
            return size, token, data

    async def trajectory(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        offset: int,
        limit: int,
        snapshot: str | None,
    ) -> tuple[int, str, bytes]:
        return await asyncio.to_thread(
            self.trajectory_bytes, Path(root), path, offset, limit, snapshot
        )


class AttachmentFilesystem(LocalFilesystem):
    """Use the original snapshot, whether it is stored on disk or in the legacy BLOB."""

    def __init__(self, file_id: UUID, original: Path | bytes) -> None:
        super().__init__(follow_links=False)
        self.file_id, self.original = file_id, original

    def open_file(self, root: Path, path: PurePosixPath):
        return super().open_file(root, PurePosixPath(str(self.file_id)))

    def read_bytes(
        self, root: Path, path: PurePosixPath, limit: int, full: bool, offset: int
    ) -> tuple[int, bytes]:
        if isinstance(self.original, Path):
            return super().read_bytes(root, path, limit, full, offset)
        size = len(self.original)
        read_limit(size, limit, full)
        return size, self.original[offset : offset + limit]

    def trajectory_bytes(
        self, root: Path, path: PurePosixPath, offset: int, limit: int, snapshot: str | None
    ) -> tuple[int, str, bytes]:
        if isinstance(self.original, Path):
            return super().trajectory_bytes(root, path, offset, limit, snapshot)
        version = TrajectoryVersion(len(self.original), (self.file_id,), ())
        size, token = version.token(snapshot, strict=True)
        return size, token, self.original[offset : offset + limit]
