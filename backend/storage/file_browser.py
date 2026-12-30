"""Resolve access to workspaces, SSH hosts, jobs and attachments before file operations."""

import asyncio
import re
from collections import deque
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path, PurePosixPath
from uuid import UUID

from fastapi import Request

from chemistry_agent.compute.environments.registry import Environments
from chemistry_agent.compute.routes import local_service
from chemistry_agent.compute.slurm.queue_remote import JOB_ID
from chemistry_agent.compute.ssh.local_ssh import enabled_aliases
from chemistry_agent.compute.ssh.ssh_profiles import shell_profiles
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.attachments import owned_attachment
from chemistry_agent.storage.file_types import PREVIEW_BYTES as PREVIEW_BYTES
from chemistry_agent.storage.filesystems.base import (
    Filesystem,
    JobLocation,
    visible_name,
)
from chemistry_agent.storage.filesystems.connections import BrowserConnections as BrowserConnections
from chemistry_agent.storage.filesystems.local import (
    AttachmentFilesystem,
    LocalFilesystem,
)
from chemistry_agent.storage.filesystems.remote import RemoteFilesystem
from chemistry_agent.storage.filesystems.runner import RunnerFilesystem

SEARCH_MATCHES = 200
SEARCH_DIRECTORIES = 300


def configured_hosts(request: Request) -> dict[str, tuple[str, str | None]]:
    settings = request.app.state.settings
    root = settings.platform_path
    profiles = shell_profiles(root)
    records = Environments(root).records()
    claimed = {row.id for row in records} | {row.ssh_alias for row in records if row.ssh_alias}
    hosts = {
        alias: alias
        for alias in set(enabled_aliases(root, settings.allowed_ssh_hosts)) | set(profiles)
        if alias not in claimed
    }
    hosts.update(
        {
            row.id: row.ssh_alias or row.id
            for row in records
            if row.enabled and not row.removed and row.transport == "ssh"
        }
    )
    return {host: (alias, profiles.get(alias)) for host, alias in hosts.items()}


@asynccontextmanager
async def remote_filesystem(
    request: Request, host: str, profile: str | None
) -> AsyncIterator[RemoteFilesystem]:
    try:
        import asyncssh
    except ImportError as exc:
        raise AgentError("browser_ssh_missing", "SSH 文件浏览需要 AsyncSSH。", 503) from exc
    try:
        async with asyncio.timeout(60):
            async with request.app.state.browser_connections.use(
                asyncssh, host, profile
            ) as backend:
                yield backend
    except (asyncssh.SFTPNoSuchFile, asyncssh.SFTPNoSuchPath) as exc:
        raise AgentError("browser_missing", "文件或目录不存在。", 404) from exc
    except (asyncssh.SFTPPermissionDenied, asyncssh.PermissionDenied) as exc:
        raise AgentError(
            "browser_access_denied", "无法访问，请检查 SSH 身份或文件权限。", 403
        ) from exc
    except asyncssh.HostKeyNotVerifiable as exc:
        raise AgentError(
            "browser_ssh_host_key", "主机密钥未获信任，请检查 SSH 设置。", 403
        ) from exc
    except TimeoutError as exc:
        raise AgentError("browser_timeout", "文件读取超时，请重试。", 504) from exc
    except (OSError, asyncssh.Error) as exc:
        raise AgentError(
            "browser_ssh_failed", "无法读取 SSH 文件，请检查连接和目录。", 502
        ) from exc


def job_location(request: Request, host: str) -> JobLocation:
    local_service(request)
    fields = request.query_params
    job_id, submitted = fields.get("job_id", ""), fields.get("submitted", "")
    if not re.fullmatch(JOB_ID, job_id) or len(job_id) > 64 or not 1 <= len(submitted) <= 80:
        raise AgentError("job_identity_invalid", "作业编号或提交时间无效。", 422)
    return JobLocation(host, job_id, submitted, fields.get("history") == "true")


def job_scheduler(request: Request):
    local_service(request)
    return request.app.state.calculation_chat.plans.slurm


@asynccontextmanager
async def job_filesystem(request: Request, job: JobLocation):
    scheduler = job_scheduler(request)
    if job.host not in scheduler.hosts():
        raise AgentError("job_host_unknown", "请先登记该 SSH 服务器别名。", 422)
    environment = await asyncio.to_thread(Environments(scheduler.root).get, job.host)
    if environment and environment.transport == "runner":
        yield RunnerFilesystem(scheduler, job), PurePosixPath()
        return
    if environment and environment.transport == "local":
        result = await scheduler.request(job.host, job.payload() | {"action": "queue_root"})
        backend = LocalFilesystem(follow_links=False)
        yield backend, await backend.root(result["directory"])
        return
    async with configured_ssh_filesystem(request, job.host) as backend:
        directory = await backend.job_root(job)
        backend.follow_links = False
        yield backend, directory


async def job_file_operation(request: Request, host: str, payload: dict) -> dict:
    scheduler = job_scheduler(request)
    if host not in scheduler.hosts():
        raise AgentError("job_host_unknown", "请先登记该 SSH 服务器别名。", 422)
    environment = await asyncio.to_thread(Environments(scheduler.root).get, host)
    if environment and environment.transport != "ssh":
        return await scheduler.request(host, payload)
    async with configured_ssh_filesystem(request, host) as backend:
        return await backend.queue_request(payload)


@contextmanager
def browser_errors() -> Iterator[None]:
    try:
        yield
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise AgentError("browser_missing", "文件或目录不存在。", 404) from exc
    except PermissionError as exc:
        raise AgentError("browser_access_denied", "没有文件读取权限。", 403) from exc
    except (OSError, RuntimeError) as exc:
        raise AgentError("browser_read_failed", "无法读取文件或目录。", 422) from exc


@asynccontextmanager
async def resolved_filesystem(request: Request, source: str, session: UUID | None, root: str):
    with browser_errors():
        if source.startswith("job:"):
            job = job_location(request, source.removeprefix("job:"))
            async with job_filesystem(request, job) as location:
                yield location
            return
        async with filesystem(request, source, session) as backend:
            yield backend, await backend.root(root)


@asynccontextmanager
async def resolved_file(
    request: Request, source: str, session: UUID | None, root: str, path: PurePosixPath
):
    if source.startswith("attachment:"):
        try:
            file_id = UUID(source.removeprefix("attachment:"))
        except ValueError as exc:
            raise AgentError("file_not_found", "文件不存在。", 404) from exc
        name, original = await owned_attachment(file_id, request)
        if path.parts != (name,):
            raise AgentError("file_not_found", "文件不存在。", 404)
        base = original.parent if isinstance(original, Path) else Path()
        with browser_errors():
            yield AttachmentFilesystem(file_id, original), base
        return
    async with resolved_filesystem(request, source, session, root) as location:
        yield location


@asynccontextmanager
async def configured_ssh_filesystem(request: Request, host: str):
    hosts = await asyncio.to_thread(configured_hosts, request)
    if host not in hosts:
        raise AgentError("browser_host_denied", "请先在服务器设置中启用该连接。", 403)
    async with remote_filesystem(request, *hosts[host]) as remote:
        yield remote


def sort_entries(entries: list[dict]) -> None:
    entries.sort(
        key=lambda item: (item["kind"] != "directory", item["name"].casefold(), item["name"])
    )


@asynccontextmanager
async def picker_filesystem(request: Request, host: str):
    local_service(request)
    if host == "local":
        yield LocalFilesystem()
    else:
        async with configured_ssh_filesystem(request, host) as backend:
            yield backend


async def list_folders(request: Request, host: str, path: str, *, children: bool = True) -> dict:
    with browser_errors():
        async with picker_filesystem(request, host) as backend:
            root = await backend.root(path, allow_missing=True)
            if not children:
                return {"path": root.as_posix(), "exists": await backend.folder_exists(root)}
            exists = True
            try:
                entries = await backend.entries(
                    root, PurePosixPath(), follow_links=False, directories_only=True
                )
            except FileNotFoundError:
                entries, exists = [], False
            except NotADirectoryError as exc:
                raise AgentError("directory_invalid", "请选择文件夹", 422) from exc
            except AgentError as exc:
                if exc.code != "browser_missing":
                    raise
                entries, exists = [], False
    sort_entries(entries)
    return {
        "path": root.as_posix(),
        "parent": root.parent.as_posix(),
        "exists": exists,
        "directories": [
            {"name": item["name"], "path": (root / item["name"]).as_posix()}
            for item in entries[:200]
        ],
        "truncated": len(entries) > 200,
    }


async def create_folder(request: Request, host: str, parent: str, name: str) -> dict:
    if not name or not visible_name(name) or "/" in name or "\\" in name:
        raise AgentError("directory_invalid", "请输入单个文件夹名称", 422)
    try:
        with browser_errors():
            async with picker_filesystem(request, host) as backend:
                root = await backend.root(parent)
                try:
                    await backend.mkdir(root, name)
                except FileExistsError as exc:
                    raise AgentError(
                        "directory_exists", "此处已存在同名文件或文件夹。", 409
                    ) from exc
    except AgentError as exc:
        if exc.code != "browser_missing":
            raise
        raise AgentError("directory_invalid", "请先打开父文件夹。", 422) from exc
    return {"path": (root / name).as_posix()}


@asynccontextmanager
async def filesystem(
    request: Request, source: str, session: UUID | None
) -> AsyncIterator[Filesystem]:
    if source == "workspace":
        if session is None:
            raise AgentError("browser_workspace_required", "请先打开一个对话。", 422)
        await request.app.state.store.require_session(str(session), request.state.user_id)
        backend = LocalFilesystem(request.app.state.workspace_files.workspace(str(session)))
    else:
        local_service(request)
        if source.startswith("ssh:"):
            async with configured_ssh_filesystem(request, source.removeprefix("ssh:")) as remote:
                yield remote
            return
        if source != "local":
            raise AgentError("browser_source_invalid", "文件位置不存在。", 404)
        backend = LocalFilesystem()
    yield backend


async def match_files(
    backend: Filesystem, root: PurePosixPath, query: str, *, details: bool = False
) -> dict:
    """Search names and relative paths without reading file contents or walking links."""
    pending = deque([PurePosixPath()])
    files = []
    scheduled = 1
    limited = False
    try:
        async with asyncio.timeout(6):
            while pending:
                directory = pending.popleft()
                try:
                    entries = await backend.entries(root, directory, follow_links=False)
                except (FileNotFoundError, NotADirectoryError, PermissionError, AgentError) as exc:
                    if not directory.parts or (
                        isinstance(exc, AgentError) and exc.status_code not in {403, 404}
                    ):
                        raise
                    continue
                for entry in sorted(entries, key=lambda item: item["name"].casefold()):
                    path = directory / entry["name"]
                    if entry["kind"] == "directory":
                        if scheduled < SEARCH_DIRECTORIES:
                            pending.append(path)
                            scheduled += 1
                        else:
                            limited = True
                    elif query in str(path).casefold():
                        match = {"name": entry["name"], "kind": "file", "path": str(path)}
                        if details:
                            match.update({key: entry.get(key) for key in ("size", "mtime")})
                        files.append(match)
                        if len(files) >= SEARCH_MATCHES:
                            return {"files": files, "limited": True}
    except TimeoutError:
        limited = True
    return {"files": files, "limited": limited}
