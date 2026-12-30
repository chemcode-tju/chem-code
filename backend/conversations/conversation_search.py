"""Search the same account-owned text shown in a chat, without copying its history."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Request
from pydantic import Field

from chemistry_agent.conversations.session_titles import first_prompt
from chemistry_agent.core.schemas import StrictModel

router = APIRouter(prefix="/api/chat-tools", tags=["conversation search"])
VISIBLE = """
    FROM sessions s
    LEFT JOIN project_sessions ps ON ps.session_id=s.id
    LEFT JOIN projects p ON p.id=ps.project_id AND p.owner_id IS s.owner_id
    WHERE s.owner_id IS ?
    AND NOT EXISTS (SELECT 1 FROM task_agent_sessions t WHERE t.session_id=s.id)
"""
HEADING = """s.id AS session,COALESCE(s.summary_title,s.title) AS title,s.updated_at,
             p.id AS project_id,p.name AS project"""
POSITION = """(SELECT COUNT(*) FROM messages earlier
               WHERE earlier.session_id=m.session_id AND earlier.seq<=m.seq)"""


class ChatSearch(StrictModel):
    query: str = Field(default="", max_length=160)
    scope: Literal["all", "titles", "user", "assistant"] = "all"
    project: UUID | None = None
    session: UUID | None = None
    before: int | None = Field(default=None, gt=0, lt=2**63)
    offset: int = Field(default=0, ge=0, le=1_000_000)
    limit: int = Field(default=24, ge=1, le=60)


def public_text(raw: str, event: str | None) -> tuple[str, str] | None:
    """Tool payloads, attachment envelopes and private model fields are not search results."""
    if event and not event.startswith(
        ("project:", "project-review:", "project-message:", "plan:", "continuation:")
    ):
        return None
    try:
        item = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(item, dict) or item.get("tool_calls"):
        return None
    role, text = item.get("role"), item.get("content")
    if role not in ("user", "assistant") or not isinstance(text, str):
        return None
    if role == "user":
        text = first_prompt(text)
    return (role, text) if text.strip() else None


def excerpt(text: str, start: int, length: int = 186) -> str:
    """Keep the match in view even when it is deep in a long report."""
    left = max(0, start - 46)
    right = left + length
    return ("…" if left else "") + text[left:right] + ("…" if right < len(text) else "")


def search_snapshot(path: Path, owner: str | None, body: ChatSearch) -> dict[str, Any]:
    """Run a consistent, read-only query off the writer queue and event loop."""
    where = VISIBLE
    params = [owner]
    for field, value in (("p.id", body.project), ("s.id", body.session)):
        if value is not None:
            where += f" AND {field}=?"
            params.append(str(value))
    tokens = list(dict.fromkeys(body.query.casefold().split()))
    result: dict[str, Any] = {"titles": [], "messages": [], "offset": None, "before": None}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        if body.before is None and body.scope in {"all", "titles"}:
            sql = f"SELECT {HEADING} {where} ORDER BY s.updated_at DESC,s.id"
            skip = body.offset
            for row in db.execute(sql, params):
                title = row["title"].casefold()
                if not all(token in title for token in tokens):
                    continue
                if skip:
                    skip -= 1
                    continue
                if len(result["titles"]) == body.limit:
                    result["offset"] = body.offset + body.limit
                    break
                result["titles"].append(dict(row))
        if not tokens or body.scope == "titles":
            return result

        # Walk newest first. The content of only one row is decoded at once.
        # Count all prior rows (including tools) only for the returned matches.
        sql = f"""
            WITH visible AS (SELECT {HEADING} {where})
            SELECT m.seq,m.payload,m.task_event,v.*
            FROM messages m JOIN visible v ON m.session_id=v.session
            WHERE m.seq < ? ORDER BY m.seq DESC
        """
        last = None
        for row in db.execute(sql, [*params, body.before or 2**63 - 1]):
            message = public_text(row["payload"], row["task_event"])
            if not message:
                continue
            role, text = message
            if body.scope not in ("all", role):
                continue
            lowered = text.casefold()
            if not all(token in lowered for token in tokens):
                continue
            if len(result["messages"]) == body.limit:
                result["before"] = last
                break
            last = row["seq"]
            through = db.execute(
                f"SELECT {POSITION} FROM messages m WHERE m.seq=?", (last,)
            ).fetchone()[0]
            item = {
                key: row[key] for key in ("session", "title", "updated_at", "project", "project_id")
            }
            item.update(role=role, through=through, snippet=excerpt(text, lowered.index(tokens[0])))
            result["messages"].append(item)
    return result


@router.post("/find")
async def find_conversations(request: Request, body: ChatSearch) -> dict[str, Any]:
    store = request.app.state.store
    return await asyncio.to_thread(
        search_snapshot, store.database_path, request.state.user_id, body
    )
