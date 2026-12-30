"""Project materials, written notes and file versions without creating a chat turn."""

from __future__ import annotations

import asyncio
import mimetypes
from collections.abc import AsyncIterator
from contextlib import ExitStack
from pathlib import Path
from typing import TYPE_CHECKING, Literal
from urllib.parse import quote
from uuid import UUID, uuid4

import aiosqlite
from fastapi import APIRouter, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import Field, field_validator

from chemistry_agent.analysis import result_store
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import StrictModel
from chemistry_agent.projects import space_index as index
from chemistry_agent.projects.library import _fingerprint, _safe_file, _source
from chemistry_agent.projects.service import require_project
from chemistry_agent.storage.attachments import save_upload
from chemistry_agent.storage.store import utc_now
from chemistry_agent.storage.workspace_files import MAX_FILE_BYTES

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store

router = APIRouter(prefix="/api/projects/{project_id}/space", tags=["project space"])
MAX_NOTES = 160
MAX_FILES = 1500
PREVIEW_LIMIT = 256 * 1024
INLINE_IMAGES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
}


class Note(StrictModel):
    kind: Literal["progress", "report"]
    title: str = Field(min_length=1, max_length=160)
    body: str = Field(min_length=1, max_length=60000)
    session_id: UUID | None = None
    run_id: UUID | None = None

    @field_validator("title", "body")
    @classmethod
    def nonempty(cls, value: str) -> str:
        if not value.strip() or "\0" in value:
            raise ValueError("请填写有效的标题和正文。")
        return value.strip()


class EditNote(Note):
    revision: int = Field(strict=True, ge=1)


class Pin(StrictModel):
    item_id: str = Field(min_length=1, max_length=2048)
    pinned: bool = Field(strict=True)


async def initialize(db: aiosqlite.Connection) -> None:
    """Keep a note's immutable revisions and manual uploads independent of chat lifecycle."""
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS project_space_notes (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
            title TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL,
            session_id TEXT, run_id TEXT, PRIMARY KEY(project_id, id, revision)
        );
        CREATE TABLE IF NOT EXISTS project_space_files (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            file_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
            name TEXT NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL,
            UNIQUE(project_id, name, sha256)
        );
        CREATE TABLE IF NOT EXISTS project_space_pins (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            item_id TEXT NOT NULL, PRIMARY KEY(project_id,item_id)
        );
    """)


async def pins(store: Store, project: str) -> list[str]:
    async with store.db.execute(
        "SELECT item_id FROM project_space_pins WHERE project_id=? ORDER BY rowid DESC",
        (project,),
    ) as rows:
        return [row[0] async for row in rows]


def note_row(row: dict) -> dict:
    key, current, latest = row["id"], row["revision"], row["versions"]
    return {
        "id": key if current == latest else f"{key}:{current}",
        "group": key,
        "revision": current,
        "version": current,
        "versions": latest,
        "kind": row["kind"],
        "source": "note",
        "at": row["updated_at"],
        "title": row["title"],
        "summary": row["body"][:250],
        "body": row["body"],
        "download_url": f"/api/projects/{row['project_id']}/space/notes/{key}/{current}.md",
        "session_id": row["session_id"],
        "run_id": row["run_id"],
    }


def file_urls(project: str, item: dict) -> None:
    url = f"/api/projects/{project}/space/files/{item['file_id']}"
    item.update(url=url, download_url=f"{url}?download=1")


def upload_item(row: dict) -> dict:
    key, name = row["file_id"], row["name"]
    return {
        "id": f"upload:{key}",
        "kind": index.file_kind(name),
        "source": "upload",
        "at": row["created_at"],
        "session_id": None,
        "title": name,
        "name": name,
        "path": name,
        "file_id": key,
        "size": row["size"],
        "mime": mimetypes.guess_type(name)[0] or "application/octet-stream",
        "group": f"upload:{name}",
        "version": row["version"],
        "versions": row["versions"],
        "text_available": bool(row["is_text"]),
    }


async def materials(
    store: Store, project: str, owner: str | None, collection: UUID | None = None
) -> tuple[list, list, bool]:
    """Only read notes and safe metadata here. Open file bytes on an explicit preview."""
    async with store.lock:
        await require_project(store, project, owner)
        async with store.db.execute(
            "SELECT n.*,max(revision) OVER(PARTITION BY n.id) versions "
            "FROM project_space_notes n WHERE n.project_id=? ORDER BY n.rowid DESC LIMIT ?",
            (project, MAX_NOTES + 1),
        ) as rows:
            notes = [note_row(dict(row)) async for row in rows]
        async with store.db.execute(
            "SELECT f.file_id,f.name,f.created_at,a.size,a.excerpt IS NOT NULL is_text,"
            "row_number() OVER(PARTITION BY f.name ORDER BY f.rowid) version,"
            "count(*) OVER(PARTITION BY f.name) versions "
            "FROM project_space_files f JOIN attachments a ON a.id=f.file_id "
            "WHERE f.project_id=? AND a.owner_id IS ? AND a.name=f.name "
            "ORDER BY f.rowid DESC LIMIT ?",
            (project, owner, MAX_FILES + 1),
        ) as rows:
            files = [upload_item(dict(row)) async for row in rows if _safe_file(row)]
        pinned = await pins(store, project)
        truncated = len(files) > MAX_FILES or len(notes) > MAX_NOTES
        include_notes = len(notes) > MAX_NOTES
        include_files = len(files) > MAX_FILES
        notes, files = notes[:MAX_NOTES], files[:MAX_FILES]
        # A long-running training project can outgrow the recent list within weeks.
        # Keep the requested attempt and pinned records available without loading
        # the entire history, or changing the ordering of the recent list.
        if truncated and (collection or pinned):
            await include_older(
                store,
                project,
                owner,
                collection,
                notes if include_notes else None,
                files if include_files else None,
            )
        automatic = await result_store.metadata(
            store, project, [item.get("file_id") or item["group"] for item in notes + files]
        )
        for item in notes + files:
            key = item.get("file_id") or item["group"]
            if key not in automatic:
                continue
            item.update(automatic[key])
            if item.get("file_id"):
                item["kind"] = index.file_kind(item["path"])
                item["title"] = Path(item["path"]).name
    return notes + files, pinned, truncated


async def include_older(
    store: Store,
    project: str,
    owner: str | None,
    collection: UUID | None,
    notes: list[dict] | None,
    files: list[dict] | None,
) -> None:
    """Supplement a bounded list while holding the same project read lock."""
    params = {"project": project, "owner": owner, "job": str(collection) if collection else None}
    wanted = (
        "WITH wanted AS (SELECT item_id FROM result_materials "
        "WHERE project_id=:project AND collection_key=:job), "
        "saved AS (SELECT item_id FROM project_space_pins WHERE project_id=:project) "
    )
    if notes is not None:
        seen = {note["id"] for note in notes}
        async with store.db.execute(
            wanted + "SELECT n.*,max(revision) OVER(PARTITION BY n.id) versions "
            "FROM project_space_notes n WHERE n.project_id=:project AND "
            "(n.id IN wanted OR n.id IN saved OR n.id IN (SELECT substr(item_id,1,41) FROM saved "
            "WHERE item_id LIKE 'note:%')) ORDER BY n.id IN wanted DESC,n.rowid DESC LIMIT 320",
            params,
        ) as rows:
            async for row in rows:
                note = note_row(dict(row))
                if note["id"] not in seen:
                    notes.append(note)
    if files is not None:
        seen = {entry["file_id"] for entry in files}
        async with store.db.execute(
            wanted + "SELECT f.file_id,f.name,f.created_at,a.size,a.excerpt IS NOT NULL is_text,"
            "row_number() OVER(PARTITION BY f.name ORDER BY f.rowid) version,"
            "count(*) OVER(PARTITION BY f.name) versions FROM project_space_files f "
            "JOIN attachments a ON a.id=f.file_id "
            "WHERE f.project_id=:project AND a.owner_id IS :owner AND a.name=f.name "
            "AND (f.file_id IN wanted OR f.name IN (SELECT name FROM project_space_files "
            "WHERE project_id=:project AND ('upload:' || file_id) IN saved)) "
            "ORDER BY f.file_id IN wanted DESC,f.rowid DESC LIMIT 1500",
            params,
        ) as rows:
            async for row in rows:
                if row["file_id"] not in seen and _safe_file(row):
                    files.append(upload_item(dict(row)))


@router.get("")
async def space(project_id: UUID, request: Request, collection: UUID | None = None) -> dict:
    state, project, owner = request.app.state, str(project_id), request.state.user_id
    result = await index.project_index(state, project, owner)
    custom, pinned, more = await materials(state.store, project, owner, collection)
    # An uploaded file later attached to a conversation remains one material.
    uploads = {item["file_id"] for item in custom if item.get("file_id")}
    sessions = {row["id"] for row in result["sessions"]}
    items = custom + [row for row in result["items"] if row.get("file_id") not in uploads]
    for item in items:
        if item.get("file_id"):
            file_urls(project, item)
        if item["source"] in ("note", "collection") and item.get("session_id") not in sessions:
            item.update(session_id=None, run_id=None)
    result.update(items=items, pins=pinned, truncated=result["truncated"] or more)
    return result


@router.put("/pin")
async def pin(project_id: UUID, body: Pin, request: Request) -> dict:
    project, store = str(project_id), request.app.state.store
    if body.pinned:
        if body.item_id.startswith("folder:"):
            from chemistry_agent.projects.space_directory import project_directory

            listing = await project_directory(project_id, request)
        else:
            async with store.lock:
                await require_project(store, project, request.state.user_id)
                row = await store._one(
                    "SELECT collection_key FROM result_materials WHERE project_id=? AND item_id=?",
                    (project, body.item_id.removeprefix("upload:")[:41]),
                )
            listing = await space(project_id, request, UUID(row[0]) if row else None)
        if not any(item["id"] == body.item_id for item in listing["items"]):
            raise AgentError("space_item_missing", "资料已变化，请刷新后重试。", 409)
    async with store.transaction():
        await require_project(store, project, request.state.user_id)
        if body.pinned:
            await store.db.execute(
                "INSERT OR IGNORE INTO project_space_pins VALUES (?,?)", (project, body.item_id)
            )
        else:
            await store.db.execute(
                "DELETE FROM project_space_pins WHERE project_id=? AND item_id=?",
                (project, body.item_id),
            )
        return {"pins": await pins(store, project)}


async def write_note(request: Request, project: str, key: str, body: Note) -> dict:
    """Save another version, preserving the original reference across edits."""
    store, owner = request.app.state.store, request.state.user_id
    async with store.transaction():
        await require_project(store, project, owner)
        version = 1
        session = str(body.session_id) if body.session_id else None
        run = str(body.run_id) if body.run_id else None
        if isinstance(body, EditNote):
            original = await store._one(
                "SELECT session_id,run_id,revision FROM project_space_notes WHERE project_id=? "
                "AND id=? ORDER BY revision DESC LIMIT 1",
                (project, key),
            )
            if not original:
                raise AgentError("space_note_missing", "没有找到此记录。", 404)
            if original["revision"] != body.revision:
                raise AgentError("space_revision", "记录已有新版，请复制草稿后刷新。", 409)
            session, run = original["session_id"], original["run_id"]
            version = body.revision + 1
        elif session or run:
            if not await store._one(
                "SELECT 1 FROM sessions s JOIN project_sessions m ON m.session_id=s.id "
                "WHERE m.project_id=? AND s.id=? AND s.owner_id IS ? AND "
                "(? IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.session_id=s.id AND r.id=?))",
                (project, session, owner, run, run),
            ):
                raise AgentError("space_source_missing", "原回复不在本项目中。", 409)
        row = {
            "project_id": project,
            "id": key,
            "kind": body.kind,
            "title": body.title,
            "body": body.body,
            "revision": version,
            "updated_at": utc_now(),
            "session_id": session,
            "run_id": run,
        }
        await store.db.execute(
            "INSERT INTO project_space_notes(project_id,id,revision,kind,title,body,"
            "updated_at,session_id,run_id) VALUES (:project_id,:id,:revision,:kind,:title,"
            ":body,:updated_at,:session_id,:run_id)",
            row,
        )
        result = note_row({**row, "versions": version})
        result.update((await result_store.metadata(store, project, [key])).get(key, {}))
        return result


@router.post("/notes", status_code=201)
async def new_note(project_id: UUID, body: Note, request: Request) -> dict:
    return await write_note(request, str(project_id), f"note:{uuid4()}", body)


@router.put("/notes/{note_id}")
async def edit_note(project_id: UUID, note_id: str, body: EditNote, request: Request) -> dict:
    return await write_note(request, str(project_id), note_id, body)


@router.get("/notes/{note_id}/{revision}.md")
async def download_note(
    project_id: UUID, note_id: str, revision: int, request: Request
) -> Response:
    """Download exactly the revision being viewed, even if another window saved an edit."""
    store, project = request.app.state.store, str(project_id)
    async with store.lock:
        await require_project(store, project, request.state.user_id)
        row = await store._one(
            "SELECT title,body FROM project_space_notes WHERE project_id=? AND id=? AND revision=?",
            (project, note_id, revision),
        )
    if not row:
        raise AgentError("space_note_missing", "没有找到此记录。", 404)
    title = " ".join(row["title"].splitlines())
    safe = "".join(c for c in title if c.isprintable() and c not in "/\\:").strip(" .")[:64]
    filename = quote(f"{safe or 'report'}-v{revision}.md", safe="")
    return Response(
        f"# {title}\n\n{row['body']}\n",
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{filename}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


class DuplicateUpload(Exception):
    """Rollback a duplicate attachment but keep the original material and its versions."""

    def __init__(self, existing: str) -> None:
        self.existing = existing


@router.post("/files", status_code=201)
async def upload(project_id: UUID, request: Request) -> dict:
    """User-selected files never create a message or start a model turn."""
    project, store, owner = str(project_id), request.app.state.store, request.state.user_id
    async with store.lock:
        await require_project(store, project, owner)

    async def register(key: str, name: str, digest: str) -> None:
        if not _safe_file({"name": name, "size": 0}):
            raise AgentError("space_name", "请选择可见的资料文件。", 422)
        await require_project(store, project, owner)
        existing = await store._one(
            "SELECT file_id FROM project_space_files WHERE project_id=? AND name=? AND sha256=?",
            (project, name, digest),
        )
        if existing:
            raise DuplicateUpload(existing["file_id"])
        await store.db.execute(
            "INSERT INTO project_space_files(project_id,file_id,name,sha256,created_at) "
            "VALUES(?,?,?,?,?)",
            (project, key, name, digest, utc_now()),
        )

    try:
        uploaded = await save_upload(request, register=register, max_bytes=MAX_FILE_BYTES)
    except DuplicateUpload as same:
        return {"file_id": same.existing, "duplicate": True}
    return {"file_id": uploaded["id"], "duplicate": False}


async def original(request: Request, project: str, key: str) -> tuple[dict, bytes | None]:
    state, owner = request.app.state, request.state.user_id
    store = state.store
    async with store.lock:
        await require_project(store, project, owner)
        own = await store._one(
            "SELECT a.id,a.name,a.size,a.on_disk,f.sha256 FROM project_space_files f "
            "JOIN attachments a ON a.id=f.file_id WHERE f.project_id=? "
            "AND a.owner_id IS ? AND a.name=f.name AND f.file_id=?",
            (project, owner, key),
        )
    item = dict(own) if own else await index.project_file(state, project, owner, key)
    if not item or not _safe_file(item):
        raise AgentError("space_file_missing", "原始资料不可用。", 404)
    if item["on_disk"]:
        return item, None
    async with store.lock:
        row = await store._one(
            "SELECT content FROM attachments WHERE id=? AND owner_id IS ?", (key, owner)
        )
    if not row:
        raise AgentError("space_file_missing", "原始资料不可用。", 404)
    return item, row["content"]


@router.get("/files/{file_id}")
async def open_file(
    project_id: UUID,
    file_id: UUID,
    request: Request,
    download: bool = False,
) -> StreamingResponse:
    """Inspect the pinned file descriptor; never serve an arbitrary project path as a web page."""
    item, blob = await original(request, str(project_id), str(file_id))
    name = item["name"]
    extension = Path(name).suffix.casefold()
    image = INLINE_IMAGES.get(extension)
    is_pdf = extension == ".pdf"
    length = item["size"]
    if not download and not image and not is_pdf:
        length = min(length, PREVIEW_LIMIT)
    disposition = "inline" if image and not download else "attachment"
    media_type = image if image and not download else "application/octet-stream"
    headers = {
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(name)}",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Length": str(length),
        "X-Preview-Truncated": "1" if length < item["size"] else "0",
    }
    stack = ExitStack()
    try:
        reader = stack.enter_context(_source(request.app.state.store.attachment_dir, item, blob))
        if item.get("sha256") or blob is not None:
            await asyncio.to_thread(_fingerprint, reader, item)
            reader.seek(0)
    except OSError as exc:
        stack.close()
        raise AgentError("space_file_missing", "原始资料不可用。", 404) from exc
    except BaseException:
        stack.close()
        raise

    async def stream() -> AsyncIterator[bytes]:
        remaining = length
        with stack:
            while remaining:
                piece = await asyncio.to_thread(reader.read, min(1024 * 256, remaining))
                if not piece:
                    break
                remaining -= len(piece)
                yield piece

    return StreamingResponse(stream(), media_type=media_type, headers=headers)
