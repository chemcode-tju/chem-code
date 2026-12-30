"""Coordinator state and outbox. All helpers run inside the caller's store lock."""

from typing import TYPE_CHECKING, Any
from uuid import uuid4

import aiosqlite

from chemistry_agent.core.errors import AgentError

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store


async def initialize(db: aiosqlite.Connection) -> None:
    """Extend old folder databases without upgrading any existing conversation."""
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS project_leads (
            project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
            lead_id TEXT UNIQUE NOT NULL REFERENCES sessions(id),
            goal TEXT NOT NULL, memory TEXT NOT NULL, revision INTEGER NOT NULL,
            auto_review INTEGER NOT NULL, host_id TEXT NOT NULL DEFAULT 'local',
            directory TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
            updated_by TEXT NOT NULL DEFAULT '', editor_run TEXT NOT NULL DEFAULT '',
            instructions TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS project_threads (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id),
            project_id TEXT NOT NULL REFERENCES project_leads(project_id) ON DELETE CASCADE,
            compute_host TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS threads_by_project ON project_threads(project_id);
        -- Keep provenance even if a folder is removed. A retry of a generated
        -- request must never be treated as user authorization.
        CREATE TABLE IF NOT EXISTS project_dispatches (
            request_id TEXT PRIMARY KEY REFERENCES chat_requests(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL, parent_turn TEXT, payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS dispatch_by_turn ON project_dispatches(parent_turn);
        CREATE TABLE IF NOT EXISTS project_review_targets (
            request_id TEXT PRIMARY KEY REFERENCES chat_requests(id) ON DELETE CASCADE,
            provider TEXT NOT NULL, destination TEXT NOT NULL, local INTEGER NOT NULL,
            backend TEXT NOT NULL, native_config TEXT
        );
        CREATE INDEX IF NOT EXISTS chat_by_run ON chat_requests(run_id);
        CREATE TABLE IF NOT EXISTS project_reports (
            event TEXT PRIMARY KEY, session_id TEXT NOT NULL
                REFERENCES project_threads(session_id) ON DELETE CASCADE,
            status TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL,
            delivered INTEGER NOT NULL DEFAULT 0, review TEXT
        );
        CREATE INDEX IF NOT EXISTS reports_by_session ON project_reports(session_id);
        CREATE INDEX IF NOT EXISTS reports_pending ON project_reports(delivered)
            WHERE delivered=0;
        CREATE INDEX IF NOT EXISTS reports_review ON project_reports(review)
            WHERE review IS NULL;

        -- Recording the event in the same commit is important when a worker
        -- finishes while the lead is busy, or the host exits before delivery.
        CREATE TRIGGER IF NOT EXISTS project_run_report AFTER UPDATE OF status ON runs
        WHEN NEW.status='completed' AND OLD.status!='completed'
          AND EXISTS(SELECT 1 FROM project_threads WHERE session_id=NEW.session_id)
          AND NOT coalesce(json_extract(NEW.context_info,'$.manual_compaction'),0)
        BEGIN
            INSERT OR IGNORE INTO project_reports(event,session_id,status,summary,created_at)
            VALUES (NEW.id, NEW.session_id,
                CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.tool_calls)
                    WHERE json_extract(value,'$.name')='ask_user_question'
                    AND json_extract(value,'$.result.status')='awaiting_user')
                THEN 'waiting' ELSE 'completed' END,
                substr(coalesce(NEW.answer,''),1,8000), NEW.finished_at);
        END;
        CREATE TRIGGER IF NOT EXISTS project_direct_failure AFTER UPDATE OF status ON runs
        WHEN NEW.status IN ('failed','cancelled','interrupted') AND OLD.status='running'
          AND EXISTS(SELECT 1 FROM project_threads WHERE session_id=NEW.session_id)
          AND NOT EXISTS(SELECT 1 FROM chat_requests WHERE run_id=NEW.id)
          AND NOT coalesce(json_extract(NEW.context_info,'$.manual_compaction'),0)
        BEGIN
            INSERT OR IGNORE INTO project_reports(event,session_id,status,summary,created_at)
            VALUES (NEW.id, NEW.session_id,
                CASE NEW.status WHEN 'cancelled' THEN 'stopped'
                    WHEN 'interrupted' THEN 'uncertain' ELSE 'failed' END,
                coalesce(NEW.error_code,''), NEW.finished_at);
        END;
        CREATE TRIGGER IF NOT EXISTS project_request_report AFTER UPDATE OF status ON chat_requests
        WHEN NEW.status IN ('failed','uncertain','withdrawn') AND OLD.status!=NEW.status
          AND EXISTS(SELECT 1 FROM project_threads WHERE session_id=NEW.session_id)
        BEGIN
            INSERT OR IGNORE INTO project_reports(event,session_id,status,summary,created_at)
            VALUES (coalesce(NEW.run_id,NEW.id), NEW.session_id,
                CASE WHEN NEW.status='withdrawn' THEN 'stopped' ELSE NEW.status END,
                substr(coalesce(NEW.error,''),1,1200), strftime('%Y-%m-%dT%H:%M:%f+00:00','now'));
        END;
        CREATE TRIGGER IF NOT EXISTS project_task_report AFTER INSERT ON messages
        WHEN NEW.task_event IS NOT NULL AND NEW.task_event NOT LIKE 'project-message:%'
          AND EXISTS(SELECT 1 FROM project_threads WHERE session_id=NEW.session_id)
        BEGIN
            INSERT OR IGNORE INTO project_reports(event,session_id,status,summary,created_at)
            VALUES ('message-'||NEW.seq, NEW.session_id, 'completed',
                substr(coalesce(json_extract(NEW.payload,'$.content'),''),1,8000),
                strftime('%Y-%m-%dT%H:%M:%f+00:00','now'));
        END;
    """)


async def add_member(store: "Store", project: str, owner: str | None, title: str) -> str:
    from chemistry_agent.storage.store import utc_now

    session, now = str(uuid4()), utc_now()
    await store.db.execute(
        "INSERT INTO sessions(id,title,created_at,updated_at,owner_id,summary_ready) "
        "VALUES(?,?,?,?,?,1)",
        (session, title, now, now, owner),
    )
    await store.db.execute(
        "INSERT INTO project_sessions(session_id,project_id) VALUES(?,?)", (session, project)
    )
    return session


async def initialize_lead(
    store: "Store",
    project: str,
    owner: str | None,
    name: str,
    goal: str,
    memory: str = "",
    auto_review: bool = True,
    host_id: str = "local",
    directory: str = "",
    instructions: str = "",
) -> str:
    from chemistry_agent.projects.locations import bind_lead
    from chemistry_agent.storage.store import utc_now

    lead = await add_member(store, project, owner, name)
    await store.db.execute(
        "INSERT INTO project_leads(project_id,lead_id,goal,memory,revision,auto_review,"
        "host_id,directory,updated_at,updated_by,instructions) VALUES(?,?,?,?,1,?,?,?,?,?,?)",
        (
            project,
            lead,
            goal,
            memory,
            auto_review,
            host_id,
            directory,
            utc_now() if goal or memory else "",
            "user" if goal or memory else "",
            instructions,
        ),
    )
    await bind_lead(store, lead, initial=True)
    return lead


async def require_lead(store: "Store", project: str, owner: str | None) -> aiosqlite.Row:
    row = await store._one(
        "SELECT p.name,l.* FROM projects p JOIN project_leads l ON l.project_id=p.id "
        "JOIN sessions s ON s.id=l.lead_id AND s.owner_id IS p.owner_id "
        "WHERE p.id=? AND p.owner_id IS ?",
        (project, owner),
    )
    if not row:
        raise AgentError("lead_not_found", "找不到项目主对话。", 404)
    return row


async def require_idle(store: "Store", project: str) -> None:
    """Do not change the meaning of a queued instruction or an in-flight approval."""
    if await store._one(
        "SELECT 1 FROM sessions s JOIN project_sessions m ON m.session_id=s.id "
        "WHERE m.project_id=? AND (s.id IN (SELECT lead_id FROM project_leads) OR "
        "s.id IN (SELECT session_id FROM project_threads)) AND "
        "(s.active_run_id IS NOT NULL OR EXISTS (SELECT 1 FROM chat_requests q "
        "WHERE q.session_id=s.id AND q.status IN ('queued','running')))",
        (project,),
    ):
        raise AgentError("project_busy", "请先等待项目对话结束或停止子任务。", 409)


async def thread_rows(
    store: "Store",
    owner: str | None,
    project: str | None = None,
    *,
    detail: bool = False,
    limit: int = -1,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """Prefer the active receipt over a queued follow-up or an older result."""
    fields = (
        ",q.id request_id,coalesce(CASE WHEN json_valid(q.body) THEN "
        "CASE WHEN json_extract(q.body,'$.session_id')=s.id "
        "THEN json_extract(q.body,'$.message') END END,'') task,"
        "coalesce(r.summary,'') summary,r.created_at reported_at,r.status report_status"
        if detail
        else ""
    )
    query = f"""
        SELECT t.project_id,s.id,s.title,s.updated_at,t.compute_host,
         b.backend, coalesce(nullif(json_extract(b.config,'$.instance_id'),''),'local-'||b.backend)
            instance_id,coalesce(json_extract(b.config,'$.host_id'),'local') host_id,
         coalesce(CASE b.backend WHEN 'builtin' THEN sm.model
            WHEN 'codex' THEN json_extract(b.config,'$.codex_model')
            WHEN 'antigravity' THEN json_extract(b.config,'$.antigravity_model') END,'') model,
         EXISTS(SELECT 1 FROM agent_approvals a WHERE a.session_id=s.id
              AND a.state='pending') pending_approval,
         CASE WHEN EXISTS(SELECT 1 FROM agent_approvals a WHERE a.session_id=s.id
              AND a.state='pending') THEN 'waiting'
          WHEN s.active_run_id IS NOT NULL THEN 'running'
          WHEN q.status IN ('queued','running') THEN q.status
          ELSE coalesce(r.status,'idle') END status {fields}
        FROM project_threads t JOIN projects p ON p.id=t.project_id
        JOIN sessions s ON s.id=t.session_id AND s.owner_id IS p.owner_id
        LEFT JOIN agent_bindings b ON b.session_id=s.id
        LEFT JOIN session_models sm ON sm.session_id=s.id
        LEFT JOIN chat_requests q ON q.rowid=CASE WHEN s.active_run_id IS NOT NULL THEN
            (SELECT max(b.rowid) FROM chat_requests b WHERE b.session_id=t.session_id
                AND b.run_id=s.active_run_id AND b.status='running')
            ELSE coalesce(
            (SELECT max(b.rowid) FROM chat_requests b WHERE b.session_id=t.session_id
                AND b.status='running'),
            (SELECT min(b.rowid) FROM chat_requests b WHERE b.session_id=t.session_id
                AND b.status='queued'),
            (SELECT max(b.rowid) FROM chat_requests b WHERE b.session_id=t.session_id)) END
        LEFT JOIN project_reports r ON r.rowid=(SELECT max(v.rowid) FROM project_reports v
            WHERE v.session_id=t.session_id)
        WHERE p.owner_id IS ? AND (? IS NULL OR t.project_id=?)
        ORDER BY s.updated_at DESC LIMIT ? OFFSET ?
    """
    async with store.db.execute(query, (owner, project, project, limit, offset)) as cursor:
        return [
            dict(row, pending_approval=bool(row["pending_approval"]))
            for row in await cursor.fetchall()
        ]


async def material_revision(store: "Store", project: str) -> int:
    """Manual uploads and note revisions are append-only, independent of the chat brief."""
    row = await store._one(
        "SELECT (SELECT count(*) FROM project_space_files WHERE project_id=?) + "
        "(SELECT count(*) FROM project_space_notes WHERE project_id=?)",
        (project, project),
    )
    return row[0]


async def overview(store: "Store", project: str, owner: str | None) -> dict:
    row = await store._one(
        "SELECT p.id,p.name,l.lead_id,coalesce(l.revision,0) revision,"
        "coalesce(l.goal,'') goal,coalesce(l.memory,'') memory,"
        "coalesce(l.host_id,'local') host_id,coalesce(l.directory,'') directory,"
        "coalesce(l.instructions,'') instructions,"
        "coalesce(l.updated_at,'') updated_at,coalesce(l.updated_by,'') updated_by,"
        "coalesce(l.auto_review,1) auto_review "
        "FROM projects p LEFT JOIN project_leads l ON l.project_id=p.id "
        "WHERE p.id=? AND p.owner_id IS ?",
        (project, owner),
    )
    if not row:
        raise AgentError("project_not_found", "项目不存在。", 404)
    async with store.db.execute(
        "SELECT s.id,coalesce(s.summary_title,s.title) title,m.project_id, "
        "s.created_at,s.updated_at FROM sessions s "
        "JOIN project_sessions m ON m.session_id=s.id WHERE m.project_id=? AND s.owner_id IS ? "
        "ORDER BY s.updated_at DESC",
        (project, owner),
    ) as cursor:
        members = [dict(item) for item in await cursor.fetchall()]
    return {
        **dict(row),
        "auto_review": bool(row["auto_review"]),
        "material_revision": await material_revision(store, project),
        "sessions": members,
        "threads": await thread_rows(store, owner, project, detail=True),
    }


def changed() -> AgentError:
    return AgentError("project_changed", "项目已更新，请重新读取后再保存。", 409)
