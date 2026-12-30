"""Read-only file operations on an existing, authenticated execution runner."""

import base64
import re
from pathlib import Path, PurePosixPath

from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.file_types import TRAJECTORY_BLOCK
from chemistry_agent.storage.filesystems.base import JobLocation, checked_path, read_limit
from chemistry_agent.storage.filesystems.local import LocalFilesystem


class RunnerFilesystem:
    """Use the same filesystem operations through the runner's authenticated transport."""

    def __init__(self, scheduler, job: JobLocation) -> None:
        self.scheduler, self.job = scheduler, job

    async def call(self, operation: str, path: PurePosixPath, **options) -> dict:
        return await self.scheduler.request(
            self.job.host,
            self.job.payload()
            | {
                "action": "queue_browse",
                "operation": operation,
                "path": "" if not path.parts else str(path),
                **options,
            },
        )

    async def root(self, path: str) -> PurePosixPath:
        return PurePosixPath()

    async def entries(
        self, root: PurePosixPath, path: PurePosixPath, *, follow_links: bool = True
    ) -> list[dict]:
        return (await self.call("directory", path, follow_links=follow_links))["entries"]

    async def read(
        self, root: PurePosixPath, path: PurePosixPath, limit: int, *, full: bool, offset: int = 0
    ) -> tuple[int, bytes]:
        response = await self.call(
            "read", path, offset=offset, limit=min(limit, TRAJECTORY_BLOCK), full=False
        )
        size = response["size"]
        read_limit(size, limit, full)
        data = bytearray(base64.b64decode(response["data"], validate=True))
        wanted = min(limit, max(0, size - offset))
        while len(data) < wanted:
            start = offset + len(data)
            _, _, chunk = await self.trajectory(
                root, path, start, min(wanted - len(data), TRAJECTORY_BLOCK), response["snapshot"]
            )
            if not chunk:
                raise AgentError("browser_changed", "文件已改变，请重新打开。", 409)
            data.extend(chunk)
        return size, bytes(data)

    async def trajectory(
        self,
        root: PurePosixPath,
        path: PurePosixPath,
        offset: int,
        limit: int,
        snapshot: str | None,
    ) -> tuple[int, str, bytes]:
        result = await self.call("range", path, offset=offset, limit=limit, snapshot=snapshot)
        return result["size"], result["snapshot"], base64.b64decode(result["data"], validate=True)


async def read_job_on_runner(root: Path, payload: dict) -> dict:
    backend = LocalFilesystem(follow_links=False)
    base = await backend.root(str(root))
    path = checked_path(payload["path"])
    operation = payload["operation"]
    if operation == "directory":
        return {
            "entries": await backend.entries(base, path, follow_links=bool(payload["follow_links"]))
        }
    if operation not in {"read", "range"}:
        raise ValueError("不支持的文件读取操作。")
    offset, limit = payload["offset"], payload["limit"]
    if (
        not isinstance(offset, int)
        or not isinstance(limit, int)
        or offset < 0
        or not 1 <= limit <= TRAJECTORY_BLOCK
    ):
        raise ValueError("读取区间无效。")
    snapshot = payload.get("snapshot")
    if snapshot is not None and not re.fullmatch(
        r"[0-9]{1,16}:[a-f0-9]{24}:[a-f0-9]{24}", snapshot
    ):
        raise ValueError("轨迹版本无效。")
    size, token, data = await backend.trajectory(base, path, offset, limit, snapshot)
    return {"size": size, "snapshot": token, "data": base64.b64encode(data).decode()}
