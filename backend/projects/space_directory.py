"""Bounded, read-only projection of an explicitly selected local project folder."""

import asyncio
import hashlib
import os
import re
import stat
import sys
import threading
from collections import OrderedDict, deque
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, Request, Response

from chemistry_agent.compute.routes import local_service
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects.files import _version, _visible
from chemistry_agent.projects.locations import clean_directory, local_project_root
from chemistry_agent.projects.service import require_project
from chemistry_agent.storage.file_types import (
    GZIP_TRAJECTORY,
    MEDIA_TYPES,
    PREVIEW_BYTES,
    TRAJECTORY_EXTENSIONS,
)
from chemistry_agent.storage.filesystems.base import checked_path
from chemistry_agent.storage.filesystems.local import open_directory
from chemistry_agent.storage.local_files import child_stat, directory_stat, open_child

router = APIRouter(prefix="/api/projects/{project_id}/space/directory", tags=["projects"])
MAX_ITEMS = 120
MAX_ENTRIES = 2400
MAX_DIRECTORIES = 64
MAX_DEPTH = 3
MAX_BYTES = 32 * 1024 * 1024
MAX_PREVIEW = 8 * 1024 * 1024
SCAN_TIMEOUT = 4.0
MAX_SCANS = 4
# A dataless macOS file may initiate a cloud download merely by being opened.
_SKIP_FLAGS = getattr(stat, "UF_HIDDEN", 0x8000) | getattr(stat, "SF_DATALESS", 0x40000000)
_SKIP_FOLDERS = {
    "agent-workspaces",
    "attachments",
    "monitor-assistant",
    "site-packages",
    "__macosx",
    "vendor",
    "venv",
    "build",
    "dist",
    "cache",
    "backup",
    "backups",
    "third_party",
    "library",
    "applications",
    "keychains",
}
_PRIVATE = re.compile(
    r"(?:^|[-_. ])(?:auth|cookies?|keys?|oauth|login|settings|config|configs|secrets?|"
    r"preferences|registry|manifest|private|session|env|access[-_]?key|identity)(?:$|[-_. ])",
    re.IGNORECASE,
)
_TEXT = set(
    ".txt .md .markdown .tex .bib .csv .tsv .json .jsonl .ndjson .dat .data .out .log "
    ".xvg .inp .in .top .itp .ener .lammps .mol .mol2 .sdf .arc .lmp .res .gen .cube "
    ".cell .xsf .axsf .pqr .pdbqt .coord .car".split()
) | (TRAJECTORY_EXTENSIONS - {".traj", ".xtc", ".trr"})
_NAMES = set(
    "readme poscar contcar xdatcar chgcar incar kpoints outcar oszicar doscar procar "
    "eigenval vasprun.xml log.lammps".split()
)
_MEDIA = {suffix: mime for suffix, mime in MEDIA_TYPES.items() if mime.startswith("image/")}
_MEDIA.update(
    {
        ".pdf": "application/pdf",
        ".tif": "image/tiff",
        ".tiff": "image/tiff",
        ".heic": "image/heic",
        ".svg": "image/svg+xml",
    }
)
_BINARY = set(
    ".traj .xtc .trr .dcd .npy .npz .h5 .hdf5 .parquet .xlsx .xls .ods .docx .pptx .odt".split()
)


@dataclass(frozen=True)
class _Location:
    project: str
    lead: str
    root: Path


class _Unavailable(Exception):
    """A project may have a useful space even if its directory is not accessible."""

    def __init__(self, reason: str, *, access: str = "") -> None:
        super().__init__(reason)
        self.access = access


@contextmanager
def _open_folder(path: Path) -> Iterator[int | Path]:
    """Request just the chosen folder. macOS can forbid symlinks on the entire path."""
    if hasattr(os, "O_NOFOLLOW_ANY"):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW_ANY
        descriptor = os.open(path, flags)
        try:
            yield descriptor
        finally:
            os.close(descriptor)
    else:
        with open_directory(Path(path.anchor), path.relative_to(path.anchor)) as descriptor:
            yield descriptor


def _changed() -> AgentError:
    return AgentError("project_changed", "项目目录或文件已变化，请刷新资料空间。", 409)


def _permitted(name: str) -> bool:
    return (
        _visible(name)
        and name.casefold() not in _SKIP_FOLDERS
        and not _PRIVATE.search(name)
        and not name.casefold().endswith((".app", ".bundle", ".photoslibrary", ".framework"))
    )


def _project_root(request: Request, directory: str) -> Path:
    root = local_project_root(clean_directory(directory))
    parts = tuple(part.casefold() for part in root.parts[1:])
    if not root.is_absolute() or len(parts) < 2:
        raise ValueError
    if os.name == "nt":
        if len(root.drive) != 2 or parts[0] in {
            "windows", "program files", "program files (x86)", "programdata", "recovery",
            "system volume information", "$recycle.bin",
        }:
            raise ValueError
        if parts[0] == "users" and (len(parts) < 3 or parts[2] == "appdata"):
            # The OS can return the short 8.3 form of a profile in TMP or TEMP.
            scratch = os.environ.get("TMP") or os.environ.get("TEMP")
            if not scratch:
                raise ValueError
            temp = Path(scratch).resolve(strict=True)
            if root == temp or not root.is_relative_to(temp):
                raise ValueError
    elif root.anchor != "/":
        raise ValueError
    if parts[0] == "private":
        # The macOS aliases /tmp and /var/folders live under /private.
        temporary = parts[1] == "tmp" and len(parts) > 2
        scratch = parts[1:3] == ("var", "folders") and len(parts) > 3
        if not temporary and not scratch:
            raise ValueError
    elif parts[0] in {
        "etc",
        "proc",
        "sys",
        "dev",
        "run",
        "system",
        "usr",
        "bin",
        "sbin",
        "opt",
        "net",
        "network",
        "volumes",
        "var",
    }:
        raise ValueError
    visible_parts = parts[1:] if parts[0] == "private" else parts
    if not all(_permitted(part) for part in visible_parts):
        raise ValueError
    home = local_project_root(str(Path.home()).casefold())
    settings = request.app.state.settings
    workspace = local_project_root(str(settings.database_path.parent).casefold())
    platform = local_project_root(str(settings.platform_path).casefold())
    # Compare case-insensitively on macOS while preserving the real path for descriptor opens.
    target = Path(root.anchor, *parts)
    if (
        (parts[0] in {"home", "users"} and len(parts) < 3)
        or target == home
        or target in home.parents
        or (
            target.parent == home
            and target.name
            in {"desktop", "documents", "downloads", "pictures", "movies", "music", "public"}
        )
        or target == workspace
        or target in workspace.parents
        or target.is_relative_to(workspace / f"{settings.database_path.name.casefold()}.files")
        or target.is_relative_to(platform)
        or target in platform.parents
    ):
        raise ValueError
    return root


async def _location(project_id: UUID, request: Request) -> _Location:
    local_service(request)
    owner = request.state.user_id
    if owner is not None:
        raise AgentError("project_scope", "仅限本机单用户工作区。", 403)
    project, store = str(project_id), request.app.state.store
    async with store.lock:
        await require_project(store, project, owner)
        row = await store._one(
            "SELECT l.lead_id,l.host_id,l.directory FROM project_leads l "
            "JOIN project_sessions m ON m.project_id=l.project_id AND m.session_id=l.lead_id "
            "JOIN sessions s ON s.id=l.lead_id AND s.owner_id IS ? WHERE l.project_id=?",
            (owner, project),
        )
    if row and row["host_id"] != "local":
        raise _Unavailable("远程项目不自动读取目录。")
    if not row or not row["directory"]:
        raise _Unavailable("请先为项目绑定本机目录。")
    try:
        root = _project_root(request, row["directory"])
    except (ValueError, RuntimeError, OSError) as exc:
        raise _Unavailable("请绑定具体的本机项目文件夹。") from exc
    return _Location(project, row["lead_id"], root)


def _format(path: PurePosixPath) -> tuple[str, bool] | None:
    suffix = path.suffix.casefold()
    if suffix in _MEDIA:
        return _MEDIA[suffix], False
    if suffix in _BINARY or GZIP_TRAJECTORY.search(path.name):
        return "application/octet-stream", False
    if suffix in _TEXT or path.name.casefold() in _NAMES:
        return {
            ".md": "text/markdown",
            ".markdown": "text/markdown",
            ".csv": "text/csv",
            ".tsv": "text/tab-separated-values",
            ".json": "application/json",
        }.get(suffix, "text/plain"), True
    return None


def _identifier(location: _Location, path: PurePosixPath) -> str:
    """A pin survives edits but cannot silently follow a different project binding."""
    identity = (location.project, location.lead, str(location.root), str(path))
    return hashlib.sha256("\0".join(identity).encode()).hexdigest()[:32]


def _owned(info: os.stat_result) -> bool:
    if os.name == "nt":
        # Windows applies the desktop user's ACL; do not follow junctions or cloud placeholders.
        return not getattr(info, "st_file_attributes", 0) & (
            stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_OFFLINE
        )
    return info.st_uid == os.getuid() and not getattr(info, "st_flags", 0) & _SKIP_FLAGS


def _readable(info: os.stat_result) -> bool:
    return (
        _owned(info)
        and stat.S_ISREG(info.st_mode)
        and info.st_nlink == 1
        and 0 < info.st_size <= MAX_BYTES
        and bool(info.st_mode & stat.S_IRUSR)
    )


def _item(location: _Location, path: PurePosixPath, info: os.stat_result) -> dict | None:
    from chemistry_agent.projects.space_index import file_kind

    media = _format(path)
    if not media:
        return None
    mime, text = media
    key = _identifier(location, path)
    url = f"/api/projects/{location.project}/space/directory/{key}?v={_version(info)}"
    return {
        "id": f"folder:{key}",
        "kind": file_kind(path.name),
        "source": "directory",
        "at": datetime.fromtimestamp(info.st_mtime, UTC).isoformat(),
        "session_id": location.lead,
        "title": path.name,
        "name": path.name,
        "path": str(path),
        "mime": mime,
        "size": info.st_size,
        "url": url,
        "download_url": f"{url}&download=1",
        "preview_truncated": text and info.st_size > PREVIEW_BYTES,
    }


def _scan(location: _Location) -> tuple[list[dict], bool]:
    """Inspect metadata only. Bound enumeration even for a directory full of excluded files."""
    pending = deque([PurePosixPath()])
    files = []
    visited, directories = 0, 1
    truncated = False
    device = None
    while pending and visited < MAX_ENTRIES:
        relative = pending.popleft()
        parent = location.root / relative
        try:
            with _open_folder(parent) as descriptor:
                current = directory_stat(descriptor)
                if device is None:
                    device = current.st_dev
                if not _owned(current) or current.st_dev != device:
                    raise PermissionError
                with os.scandir(descriptor) as children:
                    for child in children:
                        if visited >= MAX_ENTRIES:
                            truncated = True
                            break
                        visited += 1
                        if not _permitted(child.name):
                            continue
                        try:
                            # Win32 DirEntry does not report the link count or file identity.
                            info = (
                                child_stat(descriptor, child.name) if isinstance(descriptor, Path)
                                else child.stat(follow_symlinks=False)
                            )
                        except OSError:
                            continue
                        if info.st_dev != device or not _owned(info):
                            continue
                        path = relative / child.name
                        if stat.S_ISDIR(info.st_mode):
                            if len(path.parts) <= MAX_DEPTH and directories < MAX_DIRECTORIES:
                                pending.append(path)
                                directories += 1
                            else:
                                truncated = True
                        elif stat.S_ISREG(info.st_mode) and _format(path):
                            if info.st_size > MAX_BYTES:
                                truncated = True
                            elif _readable(info):
                                files.append((path, info))
        except OSError:
            if not relative.parts:
                raise
            truncated = True
    files.sort(key=lambda pair: (-pair[1].st_mtime_ns, pair[0]))
    items = []
    for path, info in files[:MAX_ITEMS]:
        try:
            if item := _item(location, path, info):
                items.append(item)
        except (OverflowError, ValueError, OSError):
            truncated = True
    return items, truncated or bool(pending) or len(files) > MAX_ITEMS


async def _listing(request: Request, location: _Location) -> tuple[list[dict], bool]:
    """Coalesce retries while macOS is waiting for a folder access decision.

    A read-only worker may be stuck inside open(2) until the user responds.
    It has no DB resources and must not hold up shutdown of the main executor.
    """
    state = request.app.state
    if not hasattr(state, "project_space_scans"):
        state.project_space_scans = {}
    scans = state.project_space_scans
    operation = scans.get(location)
    if operation is None:
        if len(scans) >= MAX_SCANS:
            raise _Unavailable("正在读取其他目录，请稍后重试。")
        loop = asyncio.get_running_loop()
        operation = scans[location] = loop.create_future()

        def done(value: tuple[list[dict], bool] | Exception) -> None:
            scans.pop(location, None)
            if not operation.done():
                operation.set_result(value)

        def read() -> None:
            try:
                result = _scan(location)
            except Exception as exc:
                result = exc
            try:
                loop.call_soon_threadsafe(done, result)
            except RuntimeError:
                pass  # The desktop closed before macOS returned.

        threading.Thread(target=read, name="Project folder", daemon=True).start()
    try:
        async with asyncio.timeout(SCAN_TIMEOUT):
            value = await asyncio.shield(operation)
    except TimeoutError as exc:
        raise _Unavailable(
            "目录读取仍在等待，请检查系统访问提示后刷新。", access="waiting"
        ) from exc
    if isinstance(value, Exception):
        raise value
    return value


def _cache(request: Request) -> OrderedDict[_Location, dict[str, str]]:
    """Avoid rescanning the whole tree for each image. No bytes or permissions are cached."""
    state = request.app.state
    if not hasattr(state, "project_space_paths"):
        state.project_space_paths = OrderedDict()
    return state.project_space_paths


@router.get("")
async def project_directory(project_id: UUID, request: Request) -> dict:
    try:
        location = await _location(project_id, request)
        try:
            items, truncated = await _listing(request, location)
        except PermissionError as exc:
            if sys.platform == "darwin":
                raise _Unavailable(
                    "请允许 Chem Code 读取此文件夹，然后刷新。", access="denied"
                ) from exc
            raise _Unavailable("没有文件读取权限。", access="denied") from exc
        except (FileNotFoundError, NotADirectoryError) as exc:
            raise _Unavailable("项目目录不存在，请检查项目设置。") from exc
        except (OSError, NotImplementedError, AttributeError) as exc:
            raise _Unavailable("项目目录不可用，请检查位置和权限。") from exc
        if await _location(project_id, request) != location:
            raise _changed()
    except _Unavailable as exc:
        return {
            "items": [],
            "truncated": False,
            "available": False,
            "reason": str(exc),
            "access": exc.access,
        }
    cache = _cache(request)
    cache[location] = {row["id"].removeprefix("folder:"): row["path"] for row in items}
    cache.move_to_end(location)
    if len(cache) > 16:
        cache.popitem(last=False)
    return {"items": items, "truncated": truncated, "available": True}


def _read(location: _Location, path: PurePosixPath, version: str, download: bool) -> Response:
    """Pin every component, then check both the open descriptor and its name after the read."""
    from chemistry_agent.projects.library import read_text_page

    media = _format(path)
    if not media or not all(_permitted(part) for part in path.parts):
        raise _changed()
    mime, text = media
    parent = location.root / path.parent

    def verify(info: os.stat_result) -> None:
        if not _readable(info) or _version(info) != version:
            raise _changed()

    with _open_folder(parent) as directory:
        if not _owned(directory_stat(directory)):
            raise _changed()
        before = child_stat(directory, path.name)
        verify(before)
        size = before.st_size
        if not download and not text and size > MAX_PREVIEW:
            raise AgentError("project_preview_size", "文件较大，请下载原件查看。", 413)
        limit = min(size, PREVIEW_BYTES) if not download and text else size
        with os.fdopen(open_child(directory, path.name), "rb") as reader:
            verify(os.fstat(reader.fileno()))
            data = reader.read(limit)
            verify(os.fstat(reader.fileno()))
            if len(data) != limit:
                raise _changed()
    with _open_folder(parent) as directory:
        verify(child_stat(directory, path.name))

    attachment = download or mime in {"image/svg+xml", "application/octet-stream"}
    disposition = "attachment" if attachment else "inline"
    headers = {
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(path.name)}",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Preview-Truncated": "1" if limit < size else "0",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cross-Origin-Resource-Policy": "same-origin",
    }
    if limit < size:
        page = read_text_page(data, 0, size)
        data = data[: page["next_offset"]]
        mime = "text/plain"
    if mime == "image/svg+xml":
        mime = "application/octet-stream"
    return Response(data, media_type=mime, headers=headers)


@router.get("/{file_id}")
async def directory_file(
    project_id: UUID, file_id: str, request: Request, v: str, download: bool = False
) -> Response:
    try:
        location = await _location(project_id, request)
        if (
            not re.fullmatch("[a-f0-9]{32}", file_id)
            or not re.fullmatch("[a-f0-9]{24}", v)
            or set(request.query_params) - {"v", "download"}
        ):
            raise AgentError("project_path", "请从资料空间重新选择文件。", 400)
        cache = _cache(request)
        if location not in cache:
            await project_directory(project_id, request)
        name = cache.get(location, {}).get(file_id)
        if not name:
            raise AgentError("project_missing", "项目中找不到该文件。", 404)
        path = checked_path(name)
        if _identifier(location, path) != file_id:
            raise _changed()
        response = await asyncio.to_thread(_read, location, path, v, download)
        if await _location(project_id, request) != location:
            raise _changed()
        return response
    except (_Unavailable, OSError, NotImplementedError, AttributeError) as exc:
        raise _changed() from exc
