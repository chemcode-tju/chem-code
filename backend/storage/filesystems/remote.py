"""SFTP access and optional remote indexing for files on a registered host."""

import asyncio
import json
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path, PurePosixPath

from chemistry_agent.compute.ssh.ssh_cache import Program, managed_request, program
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage import trajectory_index
from chemistry_agent.storage.filesystems.base import (
    JobLocation,
    TrajectoryVersion,
    checked_path,
    inside,
    read_limit,
    regular_file,
    visible_name,
)


@cache
def remote_indexer() -> Program:
    """Use the same verified helper cache as Slurm. File names only travel on stdin."""
    return program(Path(trajectory_index.__file__).read_text(encoding="utf-8"))


@dataclass
class BrowserConnection:
    task: asyncio.Task
    users: int = 0
    expiry: asyncio.TimerHandle | None = None
    home: PurePosixPath | None = None
    job_roots: OrderedDict[JobLocation, tuple[float, PurePosixPath]] = field(
        default_factory=OrderedDict
    )


class RemoteFilesystem:
    def __init__(self, connection, sftp, ssh, state: BrowserConnection) -> None:
        self.connection, self.sftp, self.ssh = connection, sftp, ssh
        self.state = state
        self.follow_links = True

    async def root(self, path: str, *, allow_missing: bool = False) -> PurePosixPath:
        if path in {"", "~"} or path.startswith("~/"):
            if self.state.home is None:
                self.state.home = PurePosixPath(await self.sftp.realpath("."))
            if not path[2:]:
                return checked_path(str(self.state.home), absolute=True)
            path = str(self.state.home / path[2:])
        requested = checked_path(path, absolute=True)
        missing = []
        while True:
            try:
                root = checked_path(await self.sftp.realpath(requested), absolute=True)
                return root.joinpath(*reversed(missing))
            except (self.ssh.SFTPNoSuchFile, self.ssh.SFTPNoSuchPath):
                if not allow_missing or requested == requested.parent:
                    raise
                missing.append(requested.name)
                requested = requested.parent

    async def target(self, root: PurePosixPath, path: PurePosixPath) -> PurePosixPath:
        if not path.parts and self.follow_links:
            return root
        target = checked_path(await self.sftp.realpath(root / path), absolute=True)
        inside(root, target)
        if not self.follow_links and target != root / path:
            raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
        return target

    async def entries(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        *,
        follow_links: bool = True,
        directories_only: bool = False,
    ) -> list[dict]:
        entries = []
        links = []

        def add(name: str, attrs) -> None:
            if attrs.type == self.ssh.FILEXFER_TYPE_DIRECTORY:
                entries.append({"name": name, "kind": "directory"})
            elif not directories_only and attrs.type == self.ssh.FILEXFER_TYPE_REGULAR:
                entries.append(
                    {
                        "name": name,
                        "kind": "file",
                        "size": attrs.size,
                        "mtime": getattr(attrs, "mtime", None),
                    }
                )

        async def add_link(name: str) -> None:
            try:
                target = await self.target(root, path / name)
                attrs = await self.sftp.stat(target)
            except (
                self.ssh.SFTPNoSuchFile,
                self.ssh.SFTPNoSuchPath,
                self.ssh.SFTPPermissionDenied,
                AgentError,
            ):
                return
            add(name, attrs)

        try:
            directory = await self.target(root, path)
            async for child in self.sftp.scandir(directory):
                name, attrs = child.filename, child.attrs
                if not visible_name(name):
                    continue
                if attrs.type == self.ssh.FILEXFER_TYPE_SYMLINK:
                    if follow_links and self.follow_links:
                        links.append(name)
                else:
                    add(name, attrs)
            for start in range(0, len(links), 12):
                await asyncio.gather(*(add_link(name) for name in links[start : start + 12]))
        except (self.ssh.SFTPNoSuchFile, self.ssh.SFTPNoSuchPath) as exc:
            raise AgentError("browser_missing", "文件或目录不存在。", 404) from exc
        except self.ssh.SFTPNotADirectory as exc:
            raise AgentError("directory_invalid", "请选择文件夹", 422) from exc
        except self.ssh.SFTPPermissionDenied as exc:
            raise AgentError("browser_access_denied", "没有文件读取权限。", 403) from exc
        return entries

    async def mkdir(self, root: PurePosixPath, name: str) -> None:
        target = root / name
        try:
            await self.sftp.mkdir(target)
        except (self.ssh.SFTPFailure, self.ssh.SFTPFileAlreadyExists) as exc:
            if await self.sftp.lexists(target):
                raise FileExistsError(name) from exc
            raise

    async def folder_exists(self, root: PurePosixPath) -> bool:
        try:
            info = await self.sftp.stat(root)
        except (self.ssh.SFTPNoSuchFile, self.ssh.SFTPNoSuchPath):
            return False
        if info.type != self.ssh.FILEXFER_TYPE_DIRECTORY:
            raise AgentError("directory_invalid", "请选择文件夹", 422)
        return True

    async def job_root(self, job: JobLocation) -> PurePosixPath:
        now = time.monotonic()
        cache = self.state.job_roots
        cached = cache.get(job)
        if cached and cached[0] > now:
            cache.move_to_end(job)
            return cached[1]
        result = await self.queue_request(job.payload() | {"action": "queue_root"})
        directory = checked_path(result["directory"], absolute=True)
        cache[job] = (time.monotonic() + 15, directory)
        cache.move_to_end(job)
        if len(cache) > 256:
            cache.popitem(last=False)
        return directory

    async def read(
        self, root: PurePosixPath, path: PurePosixPath, limit: int, *, full: bool, offset: int = 0
    ) -> tuple[int, bytes]:
        target = await self.target(root, path)
        attrs = await self.sftp.lstat(target)
        if attrs.type != self.ssh.FILEXFER_TYPE_REGULAR:
            raise regular_file()
        read_limit(attrs.size or 0, limit, full)
        count = limit + int(full)
        if attrs.size is not None:
            count = min(count, max(0, attrs.size - offset) + int(full))
        if not count:
            return attrs.size or 0, b""
        async with self.sftp.open(target, "rb") as reader:
            data = await reader.read(count, offset)
        read_limit(len(data), limit, full)
        return attrs.size if attrs.size is not None else len(data), data

    async def queue_request(self, payload: dict) -> dict:
        from chemistry_agent.compute.slurm.slurm_jobs import queue_request

        return await queue_request(self.connection, payload)

    @staticmethod
    def trajectory_version(target: PurePosixPath, attrs) -> TrajectoryVersion:
        if attrs.size is None:
            raise regular_file()
        return TrajectoryVersion(
            attrs.size, (str(target), attrs.crtime, attrs.crtime_ns), (attrs.mtime, attrs.mtime_ns)
        )

    async def frame_index(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        offset: int,
        limit: int,
        snapshot: str | None,
        first: bool,
        *,
        vasp: bool,
        header_offset: int,
    ) -> dict | None:
        target = await self.target(root, path)
        attrs = await self.sftp.lstat(target)
        if attrs.type != self.ssh.FILEXFER_TYPE_REGULAR:
            raise regular_file()
        size, token = self.trajectory_version(target, attrs).token(snapshot, strict=False)
        if offset > size:
            raise AgentError("browser_changed", "轨迹文件已改变，请重新打开。", 409)
        try:
            async with asyncio.timeout(30):
                stdout, _, code = await managed_request(
                    self.connection,
                    remote_indexer(),
                    [str(target), offset, limit, size, first, vasp, header_offset],
                )
            if code:
                return None
            batch = json.loads(stdout)
        except (self.ssh.ChannelOpenError, OSError, asyncio.IncompleteReadError, ValueError):
            # Index locally over SFTP when the server disallows a shell or has no Python.
            return None
        if not isinstance(batch, dict):
            return None
        if batch.get("error"):
            raise AgentError("browser_trajectory_invalid", batch["error"], 422)
        if batch.get("changed"):
            raise AgentError("browser_changed", "轨迹文件已改变，请重新打开。", 409)
        if not isinstance(batch.get("spans"), list) or type(batch.get("nextOffset")) is not int:
            return None
        if not offset <= batch["nextOffset"] <= size:
            return None
        attrs = await self.sftp.lstat(target)
        self.trajectory_version(target, attrs).token(token, strict=False)
        return batch | {"size": size, "snapshot": token}

    async def trajectory(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        offset: int,
        limit: int,
        snapshot: str | None,
    ) -> tuple[int, str, bytes]:
        target = await self.target(root, path)
        attrs = await self.sftp.lstat(target)
        if attrs.type != self.ssh.FILEXFER_TYPE_REGULAR:
            raise regular_file()
        strict = path.suffix.lower() == ".traj"
        size, token = self.trajectory_version(target, attrs).token(snapshot, strict=strict)
        count = min(limit, max(0, size - offset))
        if not count:
            return size, token, b""
        async with self.sftp.open(target, "rb", max_requests=64) as reader:
            data = await reader.read(count, offset)
            self.trajectory_version(target, await reader.stat()).token(token, strict=strict)
        return size, token, data
