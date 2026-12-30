"""File browser HTTP routes, trajectory batches and ranged media responses."""

import asyncio
import codecs
import re
from pathlib import PurePosixPath
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, Query, Request, Response
from fastapi.responses import JSONResponse

from chemistry_agent.compute.routes import local_service
from chemistry_agent.compute.slurm.queue_remote import dump_companions, is_dump_file
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.file_browser import (
    configured_hosts,
    job_file_operation,
    job_location,
    match_files,
    resolved_file,
    resolved_filesystem,
    sort_entries,
)
from chemistry_agent.storage.file_types import (
    GZIP_TRAJECTORY,
    MAX_FILE_BYTES,
    MEDIA_TYPES,
    PREVIEW_BYTES,
    TRAJECTORY_BLOCK,
    TRAJECTORY_EXTENSIONS,
    TRAJECTORY_NAME,
    XDATCAR_NAME,
)
from chemistry_agent.storage.filesystems.base import (
    checked_path,
    file_path,
    read_limit,
)
from chemistry_agent.storage.filesystems.remote import RemoteFilesystem
from chemistry_agent.storage.trajectory_index import (
    VASP_HEADER_BYTES,
    index_vasp,
    index_xyz_batch,
    vasp_header,
)

router = APIRouter(prefix="/api/file-browser", tags=["file browser"])
PAGE_SIZE = 150


@router.get("/sources")
async def sources(request: Request) -> dict:
    locations = [{"id": "workspace", "label": "对话工作目录"}]
    try:
        local_service(request)
    except AgentError as exc:
        if exc.code != "automation_local_only":
            raise
    else:
        locations.append({"id": "local", "label": "本机"})
        for host in sorted(await asyncio.to_thread(configured_hosts, request)):
            locations.append({"id": f"ssh:{host}", "label": host})
    return {"sources": locations}


@router.get("/directory")
async def directory(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(default="", max_length=4096),
    offset: int = Query(default=0, ge=0),
    details: bool = False,
    terminal: bool = False,
) -> dict:
    relative = checked_path(path)
    async with resolved_filesystem(request, source, session, root) as (backend, base):
        entries = await backend.entries(base, relative)
    sort_entries(entries)
    end = offset + PAGE_SIZE
    # Reuse the metadata already obtained while listing. Preserve the compact
    # legacy response and never stat each entry again for an SSH directory.
    page = entries[offset:end]
    if not details:
        omit = {"mtime"} if source.startswith("job:") else {"size", "mtime"}
        page = [{key: value for key, value in item.items() if key not in omit} for item in page]
    link = {}
    if terminal and source.startswith("job:") and isinstance(backend, RemoteFilesystem):
        from chemistry_agent.compute.hosts.terminal import remember_job

        job = job_location(request, source.removeprefix("job:"))
        if key := remember_job(request.app, job.host, job.payload(), str(base)):
            link["terminal_job"] = key
    return {
        **link,
        "root": None if source == "workspace" else str(base),
        "entries": page,
        "next_offset": end if end < len(entries) else None,
    }


@router.get("/search")
async def search(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    q: str = Query(min_length=1, max_length=200),
    details: bool = False,
) -> dict:
    async with resolved_filesystem(request, source, session, root) as (backend, base):
        if not q.strip():
            return {"files": [], "limited": False}
        return await match_files(backend, base, q.strip().casefold(), details=details)


@router.get("/preview")
async def preview(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(max_length=4096),
) -> dict:
    relative = file_path(source, path)
    async with resolved_file(request, source, session, root, relative) as (backend, base):
        size, data = await backend.read(base, relative, PREVIEW_BYTES, full=False)
    result = {"kind": "binary", "size": size, "downloadable": size <= MAX_FILE_BYTES}
    truncated = size > len(data)
    encoding = "utf-8-sig"
    if data.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
        encoding = "utf-32"
    elif data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        encoding = "utf-16"
    try:
        text = codecs.getincrementaldecoder(encoding)().decode(data, final=not truncated)
    except UnicodeDecodeError:
        return result
    if any(ord(char) < 32 and char not in "\t\r\n" for char in text):
        return result
    return result | {"kind": "text", "text": text, "truncated": truncated}


@router.get("/companions")
async def companions(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(max_length=4096),
) -> dict:
    relative = checked_path(path)
    if not is_dump_file(relative):
        raise AgentError("browser_trajectory_type", "请选择 LAMMPS 文本轨迹。", 415)
    if source.startswith("job:"):
        job = job_location(request, source.removeprefix("job:"))
        return await job_file_operation(
            request, job.host, job.payload() | {"action": "queue_metadata", "path": str(relative)}
        )
    async with resolved_filesystem(request, source, session, root) as (backend, base):
        if isinstance(backend, RemoteFilesystem):
            target = await backend.target(base, relative)
            return await backend.queue_request(
                {"action": "browser_metadata", "directory": str(target.parent), "path": target.name}
            )
        target = await asyncio.to_thread(backend.target, base, relative)
        try:
            return {"companions": await asyncio.to_thread(dump_companions, target)}
        except ValueError as exc:
            raise AgentError("browser_trajectory_type", str(exc), 415) from exc


@router.get("/trajectory")
async def trajectory(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(max_length=4096),
    offset: int = Query(default=0, ge=0, le=2**53 - 1),
    length: int = Query(default=PREVIEW_BYTES, ge=1, le=TRAJECTORY_BLOCK),
    snapshot: str | None = Query(default=None, pattern=r"^[0-9]{1,16}:[a-f0-9]{24}:[a-f0-9]{24}$"),
    index: bool = False,
    first: bool = False,
    header_offset: int = Query(default=0, ge=0, le=2**53 - 1),
) -> Response:
    relative = file_path(source, path)
    suffix = relative.suffix.lower()
    vasp = bool(XDATCAR_NAME.search(relative.name))
    if suffix in {".gz", ".bz2", ".xz", ".zip"}:
        supported = bool(GZIP_TRAJECTORY.search(relative.name))
    else:
        supported = suffix in TRAJECTORY_EXTENSIONS or bool(TRAJECTORY_NAME.match(relative.name))
    if not supported:
        raise AgentError("browser_trajectory_type", "此格式不支持分段预览。", 415)
    if index and suffix not in {".xyz", ".extxyz"} and not vasp:
        raise AgentError("browser_trajectory_type", "此格式不支持分段帧索引。", 415)
    if index and vasp and (header_offset > offset or (first and offset)):
        raise AgentError("browser_trajectory_invalid", "VASP 晶胞头或首帧偏移无效。", 422)
    if offset and not snapshot:
        raise AgentError("browser_changed", "轨迹文件已改变，请重新打开。", 409)
    async with resolved_file(request, source, session, root, relative) as (backend, base):
        header = None
        while True:
            batch = None
            if index and (vasp or not first) and isinstance(backend, RemoteFilesystem):
                batch = await backend.frame_index(
                    base,
                    relative,
                    offset,
                    length,
                    snapshot,
                    first,
                    vasp=vasp,
                    header_offset=header_offset,
                )
            if batch is None:
                size, snapshot, data = await backend.trajectory(
                    base, relative, offset, length, snapshot
                )
                if offset > size or len(data) != min(length, size - offset):
                    raise AgentError("browser_changed", "轨迹文件已改变，请重新打开。", 409)
                if not index:
                    break
                try:
                    if vasp:
                        if offset and header is None:
                            _, _, header_bytes = await backend.trajectory(
                                base, relative, header_offset, VASP_HEADER_BYTES, snapshot
                            )
                            header = vasp_header(header_bytes, header_offset)
                            if header.end > offset:
                                raise ValueError("VASP 晶胞头偏移无效。")
                        batch = await asyncio.to_thread(
                            index_vasp, data, offset, size, first=first, header=header
                        )
                    else:
                        batch = await asyncio.to_thread(
                            index_xyz_batch, data, offset, size, first=first
                        )
                except ValueError as exc:
                    raise AgentError("browser_trajectory_invalid", str(exc), 422) from exc
                batch |= {"size": size, "snapshot": snapshot}
            if batch["spans"] or batch["nextOffset"] == batch["size"]:
                if first and not batch["spans"]:
                    raise AgentError("browser_trajectory_invalid", "文件尚无完整结构帧。", 422)
                return JSONResponse(batch)
            if length == TRAJECTORY_BLOCK:
                if vasp:
                    # The browser's range scanner can continue across multiple blocks.
                    return JSONResponse(batch | {"rangeFallback": True})
                raise AgentError("browser_trajectory_frame", "单帧超过 8 MiB 分段预览上限。", 422)
            snapshot = batch["snapshot"]
            length = min(length * 4, TRAJECTORY_BLOCK)
    return Response(
        data,
        media_type="application/octet-stream",
        headers={
            "X-Trajectory-Size": str(size),
            "X-Trajectory-Snapshot": snapshot,
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/content")
async def content(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(max_length=4096),
) -> Response:
    relative = file_path(source, path)
    return await serve_file(request, source, session, root, relative, None)


@router.get("/media")
async def media(
    request: Request,
    source: str = Query(max_length=200),
    session: UUID | None = None,
    root: str = Query(default="", max_length=4096),
    path: str = Query(max_length=4096),
) -> Response:
    relative = file_path(source, path)
    media_type = MEDIA_TYPES.get(relative.suffix.lower())
    if media_type is None:
        raise AgentError("browser_media_type", "无法预览此媒体格式。", 415)
    return await serve_file(request, source, session, root, relative, media_type)


async def serve_file(
    request: Request,
    source: str,
    session: UUID | None,
    root: str,
    path: PurePosixPath,
    media_type: str | None,
) -> Response:
    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(path.name)}",
        "X-Content-Type-Options": "nosniff",
    }
    if media_type:
        headers["Accept-Ranges"] = "bytes"
    byte_range = request.headers.get("range") if media_type else None
    async with resolved_file(request, source, session, root, path) as (backend, base):
        if byte_range:
            match = re.fullmatch(r"bytes=([0-9]{1,12})-([0-9]{0,12})", byte_range)
            if not match:
                return Response(status_code=416, headers=headers)
            offset = int(match[1])
            end = min(int(match[2]), MAX_FILE_BYTES - 1) if match[2] else MAX_FILE_BYTES - 1
            if offset > end:
                return Response(status_code=416, headers=headers)
            size, data = await backend.read(base, path, end - offset + 1, full=False, offset=offset)
            read_limit(size, MAX_FILE_BYTES, True)
            if not data:
                headers["Content-Range"] = f"bytes */{size}"
                return Response(status_code=416, headers=headers)
            headers["Content-Range"] = f"bytes {offset}-{offset + len(data) - 1}/{size}"
            return Response(data, status_code=206, media_type=media_type, headers=headers)
        _, data = await backend.read(base, path, MAX_FILE_BYTES, full=True)
    return Response(data, media_type=media_type or "application/octet-stream", headers=headers)
