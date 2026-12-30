"""The local project ledger is an index. It never submits, cancels or modifies a plan."""

from __future__ import annotations

import json
import time
from datetime import datetime
from typing import TYPE_CHECKING

import aiosqlite

from chemistry_agent.analysis.result_policy import public_settings

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store

PROJECTS = """
SELECT p.id,p.name,l.lead_id,
       rp.options AS collection,rp.since AS collect_since,
       coalesce(c.enabled,0) enabled,coalesce(c.paused_until,0) paused_until,
       coalesce(c.on_failure,1) on_failure,coalesce(c.instruction,'') instruction,
       coalesce(c.revision,0) revision,coalesce(c.since,0) since,
       EXISTS(SELECT 1 FROM agent_approvals a WHERE a.session_id=l.lead_id AND a.state='pending')
           OR EXISTS(SELECT 1 FROM pending_chat_questions WHERE session_id=l.lead_id) approval,
       s.active_run_id IS NOT NULL OR EXISTS(SELECT 1 FROM chat_requests q
           WHERE q.session_id=l.lead_id AND q.status IN ('queued','running')) busy
FROM project_leads l JOIN projects p ON p.id=l.project_id
JOIN sessions s ON s.id=l.lead_id JOIN project_sessions m
ON m.session_id=l.lead_id AND m.project_id=l.project_id
LEFT JOIN continuation_policies c ON c.project_id=p.id AND c.lead_id=s.id
LEFT JOIN result_policies rp ON rp.project_id=c.project_id
WHERE p.owner_id IS NULL AND s.owner_id IS NULL ORDER BY p.rowid
"""

MEMBERS = """
SELECT m.session_id,m.project_id,coalesce(s.summary_title,s.title) AS title
FROM project_sessions m JOIN sessions s ON m.session_id=s.id
JOIN project_leads l ON m.project_id=l.project_id
WHERE s.owner_id IS NULL AND (l.lead_id=m.session_id OR EXISTS(
    SELECT 1 FROM project_threads t WHERE t.project_id=l.project_id AND t.session_id=m.session_id
))
"""
FINAL = ("delivered", "failed", "skipped")
PENDING = "status NOT IN ('delivered','failed','skipped')"


async def initialize(db: aiosqlite.Connection) -> None:
    """New settings are opt-in. Creating tables never enrolls a historical conversation."""
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS continuation_policies (
            project_id TEXT PRIMARY KEY REFERENCES project_leads(project_id) ON DELETE CASCADE,
            lead_id TEXT NOT NULL, enabled INTEGER NOT NULL, paused_until REAL NOT NULL,
            on_failure INTEGER NOT NULL, instruction TEXT NOT NULL,
            revision INTEGER NOT NULL, updated REAL NOT NULL, since REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS continuation_items (
            key TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES continuation_policies(project_id) ON DELETE CASCADE,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            source TEXT NOT NULL, host TEXT NOT NULL, job_id TEXT NOT NULL,
            submission TEXT NOT NULL, data TEXT NOT NULL,
            status TEXT NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL,
            success INTEGER, at REAL NOT NULL, updated REAL NOT NULL, request_id TEXT
        );
        CREATE INDEX IF NOT EXISTS continuation_active
           ON continuation_items(project_id,status,updated);
        CREATE UNIQUE INDEX IF NOT EXISTS continuation_follow_once
           ON continuation_items(host,job_id,submission)
           WHERE source='follow' AND status='watching';
        CREATE TABLE IF NOT EXISTS continuation_batches (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES continuation_policies(project_id) ON DELETE CASCADE,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            host TEXT NOT NULL, title TEXT NOT NULL, instruction TEXT NOT NULL,
            origin TEXT NOT NULL, total INTEGER NOT NULL CHECK(total BETWEEN 2 AND 50),
            status TEXT NOT NULL, detail TEXT NOT NULL, report_after INTEGER NOT NULL,
            created_at REAL NOT NULL, updated_at REAL NOT NULL,
            request_id TEXT UNIQUE, attempt INTEGER NOT NULL DEFAULT 0,
            report_id TEXT NOT NULL DEFAULT '', progress_id TEXT NOT NULL DEFAULT '',
            evidence TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
            next_retry REAL NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS continuation_batch_status
            ON continuation_batches(project_id,status,updated_at);
        CREATE INDEX IF NOT EXISTS continuation_batch_keys
            ON continuation_items(json_extract(data, '$.batch_id')) WHERE source='batch';
    """)


async def fetch(store: Store, sql: str, args: tuple = ()) -> list[dict]:
    """Caller owns the store lock."""
    async with store.db.execute(sql, args) as cursor:
        return [dict(row) for row in await cursor.fetchall()]


async def projects(store: Store) -> dict[str, dict]:
    result = {}
    for row in await fetch(store, PROJECTS):
        row["collection"] = public_settings(row["collection"])
        row.update(enabled=bool(row["enabled"]), on_failure=bool(row["on_failure"]))
        result[row["id"]] = row
    return result


async def items(store: Store, *, history: bool = False) -> list[dict]:
    where = "status != 'watching' AND source!='batch'" if history else PENDING
    limit = "LIMIT 250" if history else ""
    result = []
    for row in await fetch(
        store, f"SELECT * FROM continuation_items WHERE {where} ORDER BY updated DESC {limit}"
    ):
        data = json.loads(row.pop("data"))
        row["success"] = bool(row["success"]) if row["success"] is not None else None
        result.append({**data, **row})
    return result


async def register(store: Store, entry: dict) -> None:
    """Keep the original host mapping and immutable identity through future profile changes."""
    identity = {
        k: entry[k]
        for k in (
            "title",
            "session_title",
            "plan_id",
            "node_id",
            "generic_job_id",
            "alias",
            "user",
            "submitted",
            "name",
            "identity",
        )
    }
    if entry.get("source") in ("follow", "batch") and entry.get("scheduler_logs"):
        identity["scheduler_logs"] = entry["scheduler_logs"]
    if entry.get("source") == "batch":
        identity.update(batch_id=entry["batch_id"], exit_code=entry.get("exit_code"), history=True)
    await store.db.execute(
        "INSERT INTO continuation_items "
        "(key,project_id,session_id,source,host,job_id,submission,data,"
        "status,state,detail,at,updated) "
        "VALUES(?,?,?,?,?,?,?,?,'watching',?,'',0,?) ON CONFLICT(key) DO NOTHING",
        (
            entry["key"],
            entry["project_id"],
            entry["session_id"],
            entry["source"],
            entry["host"],
            entry["job_id"],
            entry["submitted"],
            json.dumps(identity, ensure_ascii=False),
            entry["state"],
            time.time(),
        ),
    )


async def transition(
    store: Store,
    entry: dict,
    status: str,
    detail: str = "",
    *,
    state: str | None = None,
    success: bool | None = None,
    request_id: str | None = None,
) -> None:
    """Compare the previous status so a late result cannot revive an unfollowed job."""
    new_state = state or entry["state"]
    request_id = request_id or entry.get("request_id")
    if (entry["status"], entry["detail"], entry["state"], entry.get("request_id")) == (
        status,
        detail,
        new_state,
        request_id,
    ):
        return
    now = time.time()
    at = entry.get("at") or (now if status != "watching" else 0)
    await store.db.execute(
        "UPDATE continuation_items SET status=?,detail=?,state=?,updated=?,at=?,"
        "success=coalesce(?,success),request_id=? WHERE key=? AND status=?",
        (status, detail, new_state, now, at, success, request_id, entry["key"], entry["status"]),
    )
    if status == "skipped":
        await store.db.execute(
            "UPDATE result_collections SET status=CASE WHEN files>0 THEN 'ready' ELSE 'failed' END,"
            "detail='已停止后续整理',next_retry=0,updated=? WHERE key=? "
            "AND status IN ('queued','fetching','analyzing','retry') AND EXISTS ("
            "SELECT 1 FROM continuation_items WHERE key=? AND status='skipped')",
            (now, entry["key"], entry["key"]),
        )


def timestamp(value: str | None) -> float:
    if not value:
        return 0
    try:
        return datetime.fromisoformat(value).timestamp()
    except (ValueError, TypeError, OSError, OverflowError):
        return 0


def project_view(project: dict, jobs: list[dict], events: list[dict], now: float) -> dict:
    own = [job for job in jobs if job["project_id"] == project["id"]]
    last = next((event for event in events if event["project_id"] == project["id"]), None)
    if not project["enabled"]:
        status, reason = "off", "未开启自动接续"
    elif project["paused_until"] > now:
        status, reason = "paused", "已暂缓自动接续"
    elif project["approval"]:
        status, reason = "approval", "等待用户批准或回答"
    elif project["busy"]:
        status, reason = "working", "主对话正在处理"
    elif last and last["status"] in ("blocked", "failed"):
        status, reason = "attention", last["detail"]
    elif own and all(job["status"] in ("unavailable", "blocked") for job in own):
        status, reason = "attention", own[0]["reason"]
    elif own:
        status, reason = "waiting", "等待作业或方案条件"
    else:
        status, reason = "idle", "暂无待接续作业"
    public = {
        key: value for key, value in project.items()
        if key not in ("since", "collect_since", "approval", "busy")
    }
    return {
        **public,
        "paused_until": int(project["paused_until"]),
        "status": status,
        "reason": reason,
    }
