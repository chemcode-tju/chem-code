"""Common path checks, job identities and file versions, independent of the transport."""

import hashlib
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Protocol

from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.file_types import INTERNAL_FILES

HIDDEN_NAMES = INTERNAL_FILES | {"archive", "__pycache__", "node_modules"}


def visible_name(name: str) -> bool:
    return (
        not name.startswith(".")
        and name.casefold() not in HIDDEN_NAMES
        and not any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in name)
    )


def checked_path(name: str, *, absolute: bool = False) -> PurePosixPath:
    path = PurePosixPath(name)
    if path.is_absolute() != absolute or any(
        not visible_name(part) for part in path.parts if part not in {"/", "//"}
    ):
        raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
    return path


def file_path(source: str, name: str) -> PurePosixPath:
    return PurePosixPath(name) if source.startswith("attachment:") else checked_path(name)


def inside(root: PurePosixPath, path: PurePosixPath) -> None:
    if not path.is_relative_to(root):
        raise AgentError("browser_path_invalid", "无法访问此路径。", 403)
    checked_path(path.relative_to(root).as_posix())


class Filesystem(Protocol):
    async def root(self, path: str) -> PurePosixPath: ...

    async def entries(
        self, root: PurePosixPath, path: PurePosixPath, *, follow_links: bool = True
    ) -> list[dict]: ...

    async def read(
        self, root: PurePosixPath, path: PurePosixPath, limit: int, *, full: bool, offset: int = 0
    ) -> tuple[int, bytes]: ...

    async def trajectory(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        offset: int,
        limit: int,
        snapshot: str | None,
    ) -> tuple[int, str, bytes]: ...


@dataclass(frozen=True)
class TrajectoryVersion:
    size: int
    identity: tuple
    modified: tuple

    def token(self, snapshot: str | None, *, strict: bool) -> tuple[int, str]:
        identity = self.digest(self.identity)
        version = self.digest(self.modified)
        if snapshot is None:
            return self.size, f"{self.size}:{identity}:{version}"
        size, saved_identity, saved_version = snapshot.split(":")
        size = int(size)
        if (
            identity != saved_identity
            or self.size < size
            or ((strict or self.size == size) and (self.size != size or version != saved_version))
        ):
            raise AgentError("browser_changed", "轨迹文件已改变，请重新打开。", 409)
        return size, snapshot

    @staticmethod
    def digest(values: tuple) -> str:
        return hashlib.sha256(repr(values).encode()).hexdigest()[:24]


def read_limit(size: int, limit: int, full: bool) -> None:
    if full and size > limit:
        raise AgentError("browser_file_size", "文件超过 128 MiB。", 413)


def regular_file() -> AgentError:
    return AgentError("browser_not_file", "只能读取普通文件。", 422)


@dataclass(frozen=True)
class JobLocation:
    host: str
    job_id: str
    submitted: str
    history: bool

    def payload(self) -> dict:
        return {"job_id": self.job_id, "submitted": self.submitted, "history": self.history}
