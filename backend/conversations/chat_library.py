"""Account-scoped prompt templates and annotations referencing existing chat messages."""

from __future__ import annotations

from typing import Any
from uuid import UUID, uuid4

import aiosqlite
from fastapi import APIRouter, Query, Request
from pydantic import Field

from chemistry_agent.conversations.conversation_search import (
    HEADING,
    POSITION,
    VISIBLE,
    public_text,
)
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import StrictModel
from chemistry_agent.storage.store import utc_now

router = APIRouter(prefix="/api/chat-tools", tags=["chat library"])


async def initialize(db: aiosqlite.Connection) -> None:
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS chat_marks (
            id TEXT PRIMARY KEY,
            message_seq INTEGER UNIQUE NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
            tag TEXT NOT NULL, note TEXT NOT NULL, revision INTEGER NOT NULL,
            created_at TEXT NOT NULL, modified_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS prompt_templates (
            id TEXT PRIMARY KEY, owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL, body TEXT NOT NULL, tag TEXT NOT NULL,
            pinned INTEGER NOT NULL, revision INTEGER NOT NULL,
            modified_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS prompt_templates_owner ON prompt_templates(owner_id);
    """)


class Item(StrictModel):
    tag: str = Field(default="", max_length=40, pattern=r"^[^\x00-\x1f\x7f]*$")
    revision: int = Field(default=0, ge=0, lt=2**31)


class Mark(Item):
    session: UUID
    through: int = Field(ge=1, le=2**53 - 1)
    note: str = Field(default="", max_length=4000)


class Template(Item):
    title: str = Field(min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")
    body: str = Field(min_length=1, max_length=16000)
    pinned: bool = False


def missing() -> AgentError:
    return AgentError("library_missing", "未找到这条记录。", 404)


def changed() -> AgentError:
    return AgentError("library_changed", "这条记录已在别处更新。请重新打开后再编辑。", 409)


@router.get("/templates")
async def templates(request: Request) -> list[dict[str, Any]]:
    store = request.app.state.store
    async with (
        store.lock,
        store.db.execute(
            "SELECT id,title,body,tag,pinned,modified_at,revision FROM prompt_templates "
            "WHERE owner_id IS ? ORDER BY pinned DESC,modified_at DESC,id",
            (request.state.user_id,),
        ) as cursor,
    ):
        return [dict(row) | {"pinned": bool(row["pinned"])} for row in await cursor.fetchall()]


@router.put("/templates/{identifier}")
async def save_template(identifier: UUID, body: Template, request: Request) -> dict[str, Any]:
    """A stale editor cannot overwrite another window's changes."""
    store = request.app.state.store
    owner = request.state.user_id
    key, now = str(identifier), utc_now()
    async with store.transaction():
        row = await store._one("SELECT * FROM prompt_templates WHERE id=?", (key,))
        if row is not None and row["owner_id"] != owner:
            raise missing()
        fields = (body.title, body.body, body.tag, int(body.pinned))
        if row is None:
            if body.revision:
                raise missing()
            await store.db.execute(
                "INSERT INTO prompt_templates"
                "(id,owner_id,title,body,tag,pinned,revision,modified_at)"
                " VALUES (?,?,?,?,?,?,1,?)",
                (key, owner, *fields, now),
            )
        elif tuple(row[k] for k in ("title", "body", "tag", "pinned")) == fields:
            return {"id": key, "revision": row["revision"]}
        else:
            if body.revision != row["revision"]:
                raise changed()
            await store.db.execute(
                "UPDATE prompt_templates SET title=?,body=?,tag=?,pinned=?,revision=revision+1,"
                "modified_at=? WHERE id=?",
                (*fields, now, key),
            )
    return {"id": key, "revision": body.revision + 1}


@router.delete("/templates/{identifier}")
async def remove_template(
    identifier: UUID, request: Request, revision: int = Query(gt=0, lt=2**31)
) -> dict:
    store = request.app.state.store
    async with store.transaction():
        row = await store._one(
            "SELECT revision FROM prompt_templates WHERE id=? AND owner_id IS ?",
            (str(identifier), request.state.user_id),
        )
        if row is None:
            raise missing()
        if row["revision"] != revision:
            raise changed()
        await store.db.execute("DELETE FROM prompt_templates WHERE id=?", (str(identifier),))
    return {"removed": True}


def mark_query(*, content: bool = False) -> str:
    fields = ",m.payload,m.task_event" if content else ""
    return f"""
    WITH visible AS (SELECT {HEADING} {VISIBLE})
    SELECT b.id,b.tag,b.note,b.revision,b.created_at,b.modified_at,v.*{fields},
           {POSITION} AS through
    FROM chat_marks b JOIN messages m ON b.message_seq=m.seq
    JOIN visible v ON v.session=m.session_id
"""


@router.get("/marks")
async def marks(request: Request, session: UUID | None = None) -> list[dict[str, Any]]:
    """Load references for a chat or a compact list for the library. Never copy user reports."""
    store = request.app.state.store
    query = mark_query(content=session is None)
    params = [request.state.user_id]
    if session is not None:
        query += " WHERE v.session=?"
        params.append(str(session))
    query += " ORDER BY b.modified_at DESC,b.id"
    result = []
    async with store.lock, store.db.execute(query, params) as cursor:
        async for row in cursor:
            item = dict(row)
            if session is None:
                message = public_text(item.pop("payload"), item.pop("task_event"))
                if not message:
                    continue
                role, text = message
                item.update(role=role, snippet=text[:260], truncated=len(text) > 260)
            result.append(item)
    return result


@router.get("/marks/{identifier}")
async def mark_content(identifier: UUID, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    query = mark_query(content=True) + " WHERE b.id=?"
    async with store.lock:
        row = await store._one(query, (request.state.user_id, str(identifier)))
    if row is None:
        raise missing()
    item = dict(row)
    message = public_text(item.pop("payload"), item.pop("task_event"))
    if not message:
        raise missing()
    return item | {"role": message[0], "text": message[1]}


@router.put("/marks")
async def save_mark(body: Mark, request: Request) -> dict[str, Any]:
    """Bind to a persisted answer, never to the current visual index or tool trace."""
    store = request.app.state.store
    async with store.transaction():
        row = await store._one(
            f"""
            WITH visible AS (SELECT s.id {VISIBLE} AND s.id=?)
            SELECT m.seq,m.payload,m.task_event,b.id,b.revision,b.note,b.tag FROM visible v
              JOIN messages m ON m.session_id=v.id LEFT JOIN chat_marks b ON b.message_seq=m.seq
            ORDER BY m.seq LIMIT 1 OFFSET ?
            """,
            (request.state.user_id, str(body.session), body.through - 1),
        )
        message = public_text(row["payload"], row["task_event"]) if row else None
        if not message or message[0] != "assistant":
            raise missing()
        now = utc_now()
        if row["id"]:
            key = row["id"]
            if body.tag == row["tag"] and body.note == row["note"]:
                return {"id": key, "revision": row["revision"]}
            if row["revision"] != body.revision:
                raise changed()
            await store.db.execute(
                "UPDATE chat_marks SET tag=?,note=?,revision=revision+1,modified_at=? WHERE id=?",
                (body.tag, body.note, now, key),
            )
        else:
            if body.revision:
                raise missing()
            key = str(uuid4())
            await store.db.execute(
                "INSERT INTO chat_marks(id,message_seq,tag,note,revision,created_at,modified_at) "
                "VALUES (?,?,?,?,1,?,?)",
                (key, row["seq"], body.tag, body.note, now, now),
            )
    return {"id": key, "revision": body.revision + 1}


@router.delete("/marks/{identifier}")
async def remove_mark(
    identifier: UUID, request: Request, revision: int = Query(gt=0, lt=2**31)
) -> dict:
    store = request.app.state.store
    async with store.transaction():
        row = await store._one(
            mark_query() + " WHERE b.id=?", (request.state.user_id, str(identifier))
        )
        if row is None:
            raise missing()
        if revision != row["revision"]:
            raise changed()
        await store.db.execute("DELETE FROM chat_marks WHERE id=?", (str(identifier),))
    return {"removed": True}
