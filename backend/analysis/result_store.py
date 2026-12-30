"""Durable per-attempt collection receipts and material provenance."""

from __future__ import annotations

import json
import time
from typing import TYPE_CHECKING

import aiosqlite

from chemistry_agent.analysis.result_policy import public_settings
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import continuation_index as ledger

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store

ACTIVE = ("queued", "fetching", "analyzing", "retry")
RETRYABLE = ("failed", "partial")
RESULT_FIELDS = (
    "status",
    "detail",
    "files",
    "derived",
    "updated",
    "next_retry",
    "report_id",
    "model",
)


async def initialize(db: aiosqlite.Connection) -> None:
    """No historical project, job or conversation is opted in by this migration."""
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS result_policies (
            project_id TEXT PRIMARY KEY REFERENCES continuation_policies(project_id)
                ON DELETE CASCADE,
            options TEXT NOT NULL, since REAL NOT NULL, boundary TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS result_collections (
            key TEXT PRIMARY KEY REFERENCES continuation_items(key) ON DELETE CASCADE,
            status TEXT NOT NULL, detail TEXT NOT NULL, updated REAL NOT NULL,
            next_retry REAL NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
            files INTEGER NOT NULL DEFAULT 0, derived INTEGER NOT NULL DEFAULT 0,
            report_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
            evidence TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
            notified INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS result_status ON result_collections(status,next_retry);
        CREATE INDEX IF NOT EXISTS result_notified ON result_collections(notified, status);
        CREATE TABLE IF NOT EXISTS result_materials (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            item_id TEXT NOT NULL, collection_key TEXT NOT NULL,
            session_id TEXT NOT NULL, host TEXT NOT NULL, job_id TEXT NOT NULL,
            state TEXT NOT NULL, path TEXT NOT NULL, derived INTEGER NOT NULL,
            truncated INTEGER NOT NULL, original_size INTEGER NOT NULL,
            file_id TEXT REFERENCES attachments(id) ON DELETE CASCADE,
            system_revision INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(project_id,item_id)
        );
        CREATE INDEX IF NOT EXISTS result_attempt ON result_materials(project_id,collection_key);
    """)
    # Never automatically bill twice for an interrupted, possibly delivered interpretation.
    await db.execute(
        "UPDATE result_collections SET status='partial',detail=?,updated=?,next_retry=0 "
        "WHERE status='analyzing' AND files>0",
        ("解读中断，本地结果已保存，可单独重试解读", time.time()),
    )
    await db.execute(
        "UPDATE result_collections SET status='queued',detail=?,updated=?,next_retry=0 "
        "WHERE status='fetching'",
        ("重新核对作业并取回结果", time.time()),
    )


async def receipts(store: Store, keys: list[str]) -> dict[str, dict]:
    """Read only display fields, never expose the entire evidence payload in a queue row."""
    if not keys:
        return {}
    rows = await ledger.fetch(
        store,
        f"SELECT r.key,{','.join('r.' + key for key in RESULT_FIELDS)},"
        "EXISTS (SELECT 1 FROM result_materials m WHERE m.project_id=i.project_id "
        "AND m.collection_key=r.key) AS has_materials "
        "FROM result_collections r JOIN continuation_items i ON r.key=i.key "
        "WHERE r.key IN (SELECT value FROM json_each(?))",
        (json.dumps(keys),),
    )
    result = {}
    for row in rows:
        key = row.pop("key")
        row["has_materials"] = bool(row["has_materials"])
        row["can_retry"] = row["status"] in RETRYABLE
        result[key] = row
    return result


async def reconfigure(store: Store, project: str, *, disabled: bool, on_failure: bool) -> None:
    """A pause may resume I/O. Never implicitly replay an ambiguous model turn."""
    await store.db.execute(
        "UPDATE result_collections SET status=CASE WHEN files>0 AND "
        "(result_collections.status='analyzing' OR ?1 OR i.success=0 AND NOT ?2) THEN 'partial' "
        "WHEN ?1 OR i.success=0 AND NOT ?2 THEN 'failed' ELSE 'queued' END, "
        "detail=CASE WHEN files>0 THEN '设置已变更，已保留本地结果' "
        "WHEN ?1 OR i.success=0 AND NOT ?2 THEN '已停止整理' ELSE '等待按最新设置取回' END,"
        "updated=?3,next_retry=0 FROM continuation_items i WHERE i.project_id=?4 "
        "AND i.key=result_collections.key "
        "AND result_collections.status IN ('queued','fetching','analyzing','retry')",
        (disabled, on_failure, time.time(), project),
    )


async def metadata(store: Store, project: str, ids: list[str]) -> dict[str, dict]:
    if not ids:
        return {}
    rows = await ledger.fetch(
        store,
        "SELECT item_id,collection_key,session_id,host,job_id,state,path,derived,truncated,"
        "original_size FROM result_materials WHERE project_id=? "
        "AND item_id IN (SELECT value FROM json_each(?))",
        (project, json.dumps(ids)),
    )
    result = {}
    for row in rows:
        key = row.pop("item_id")
        row.update(
            source="collection", derived=bool(row["derived"]), truncated=bool(row["truncated"])
        )
        if not row["path"]:
            for field in ("path", "original_size"):
                row.pop(field)
        result[key] = row
    return result


async def tag(
    store: Store,
    item: dict,
    material: str,
    *,
    path: str = "",
    derived: bool = False,
    truncated: bool = False,
    size: int = 0,
    revision: int = 0,
) -> None:
    await store.db.execute(
        "INSERT INTO result_materials(project_id,item_id,collection_key,session_id,host,job_id,"
        "state,path,derived,truncated,original_size,file_id,system_revision) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            item["project_id"],
            material,
            item["key"],
            item["session_id"],
            item["host"],
            item["job_id"],
            item["state"],
            path,
            derived,
            truncated,
            size,
            material if path else None,
            revision,
        ),
    )


async def retry(store: Store, project: str, key: str) -> None:
    """Re-run only the missing stage. Never change a finished lead delivery or the Slurm job."""
    row = await store._one(
        "SELECT r.status,i.status AS job_status,i.success,c.enabled,c.paused_until,c.on_failure,"
        "p.options FROM result_collections r JOIN continuation_items i ON i.key=r.key "
        "JOIN continuation_policies c ON c.project_id=i.project_id "
        "JOIN result_policies p ON p.project_id=i.project_id "
        "JOIN project_message_members m ON m.project_id=i.project_id AND m.id=i.session_id "
        "WHERE i.project_id=? AND r.key=? AND m.lead_id=c.lead_id AND m.owner_id IS NULL",
        (project, key),
    )
    if not row:
        raise AgentError("result_missing", "没有找到该项目的整理记录。", 404)
    rules = public_settings(row["options"])
    if not row["enabled"] or row["paused_until"] > time.time() or not rules["enabled"]:
        raise AgentError("result_paused", "请先恢复主对话接续并开启自动整理。", 409)
    if (
        row["status"] not in RETRYABLE
        or row["job_status"] in ("watching", "skipped")
        or not (row["success"] or row["on_failure"])
    ):
        raise AgentError("result_closed", "此作业当前不能重试整理。", 409)
    await store.db.execute(
        "UPDATE result_collections SET status='queued',detail=?,updated=?,"
        "attempts=0,next_retry=0,notified=0 WHERE key=?",
        ("等待重新解读" if row["status"] == "partial" else "等待重新取回", time.time(), key),
    )


async def notify_delivered(store: Store, projects: list[str]) -> None:
    """A plan may have woken the lead itself. Leave a receipt without triggering another turn."""
    from chemistry_agent.analysis.result_materials import first_metric
    from chemistry_agent.projects.reports import append_event

    if not projects:
        return
    sql = """
        SELECT r.key,r.status,r.files,r.evidence,i.host,i.job_id,c.lead_id FROM result_collections r
        JOIN continuation_items i ON i.key=r.key
        JOIN continuation_policies c ON c.project_id=i.project_id
        JOIN result_policies p ON p.project_id=i.project_id
        JOIN project_message_members m ON m.project_id=i.project_id AND m.id=i.session_id
        JOIN sessions s ON s.id=c.lead_id
        WHERE r.notified=0 AND r.status IN ('partial','ready','failed')
          AND i.status='delivered' AND s.active_run_id IS NULL AND s.owner_id IS NULL
          AND m.owner_id IS NULL AND m.lead_id=s.id AND c.enabled AND c.paused_until<=?
          AND json_extract(p.options,'$.enabled')=1
          AND i.project_id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM chat_requests WHERE session_id=s.id
                          AND status IN ('queued','running'))
        ORDER BY r.updated LIMIT 24
    """
    params = (time.time(), json.dumps(projects))
    async with store.lock:
        if not await store._one(sql, params):
            return
    async with store.transaction():
        for row in await ledger.fetch(store, sql, params):
            body = f"**资料空间** · {row['host']} #{row['job_id']}"
            if row["files"]:
                body += f" · 已保存报告和 {row['files']} 个结果文件"
                metric = first_metric(row["evidence"])
                if metric:
                    body += f" · {metric}"
                if row["status"] == "partial":
                    body += " · 模型解读待重试"
            else:
                body += " · 未取回结果，详情见「主对话接续」"
            event = f"collection:{row['key']}:{row['status']}"
            await append_event(store, row["lead_id"], event, body)
            await store.db.execute(
                "UPDATE result_collections SET notified=1 WHERE key=?", (row["key"],)
            )
