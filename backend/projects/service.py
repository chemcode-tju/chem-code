"""Account-owned folders with opt-in, durable project conversations."""

import hashlib
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import aiosqlite
from fastapi import APIRouter, Query, Request
from pydantic import Field, field_validator

from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import StrictModel
from chemistry_agent.projects.records import (
    changed,
    initialize,
    initialize_lead,
    material_revision,
    overview,
    require_idle,
    thread_rows,
)

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store


router = APIRouter(prefix="/api/projects", tags=["projects"])


async def init_project_schema(db: aiosqlite.Connection) -> None:
    await db.executescript("""
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY, owner_id TEXT REFERENCES users(id), name TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner_id);
        CREATE TABLE IF NOT EXISTS project_creations (
            request_key TEXT PRIMARY KEY, body_hash TEXT NOT NULL,
            project_id TEXT REFERENCES projects(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS project_creation_id ON project_creations(project_id);
        CREATE TABLE IF NOT EXISTS project_sessions (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS project_members ON project_sessions(project_id);
    """)
    await initialize(db)
    from chemistry_agent.projects.messages import init_message_schema

    await init_message_schema(db)


class ProjectName(StrictModel):
    name: str = Field(min_length=1, max_length=80)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("项目名称不能为空。")
        return value.strip()


class ProjectBrief(ProjectName):
    instructions: str = Field(default="", max_length=4000)
    goal: str = Field(default="", max_length=2000)
    memory: str = Field(default="", max_length=6000)
    auto_review: bool = True
    host_id: str = Field(default="local", pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    directory: str = Field(default="", max_length=2048)

    @field_validator("directory")
    @classmethod
    def clean_directory(cls, value: str) -> str:
        from chemistry_agent.projects.locations import clean_directory

        return clean_directory(value)

    def validate_location(self, request: Request) -> None:
        from chemistry_agent.projects.dispatch import local_request
        from chemistry_agent.projects.locations import require_location

        require_location(
            request.app.state.agent_backends.hosting,
            self.host_id,
            self.directory,
            local_request(request),
        )


class CreateProject(ProjectBrief):
    coordinated: bool = False
    request_id: UUID | None = None


class UpdateProject(ProjectBrief):
    revision: int = Field(ge=0)


class ProjectAssignment(StrictModel):
    project_id: UUID | None = None


async def require_project(store: "Store", project_id: str, owner_id: str | None) -> None:
    row = await store._one(
        "SELECT id FROM projects WHERE id=? AND owner_id IS ?", (project_id, owner_id)
    )
    if row is None:
        raise AgentError("project_not_found", "项目不存在。", 404)


@router.get("")
async def list_projects(request: Request) -> list[dict]:
    store = request.app.state.store
    async with store.lock:
        async with store.db.execute(
            "SELECT p.id,p.name,l.lead_id,coalesce(l.revision,0) revision FROM projects p "
            "LEFT JOIN project_leads l ON l.project_id=p.id WHERE owner_id IS ? ORDER BY p.rowid",
            (request.state.user_id,),
        ) as cursor:
            projects = {
                row["id"]: {**dict(row), "sessions": [], "threads": []}
                for row in await cursor.fetchall()
            }
        if not projects:
            return []
        async with store.db.execute(
            "SELECT s.id, COALESCE(s.summary_title,s.title) title, ps.project_id, "
            "s.created_at, s.updated_at FROM sessions s "
            "JOIN project_sessions ps ON ps.session_id=s.id "
            "JOIN projects p ON p.id=ps.project_id "
            "WHERE s.owner_id IS ? AND p.owner_id IS ? ORDER BY s.updated_at DESC, s.id",
            (request.state.user_id, request.state.user_id),
        ) as cursor:
            for row in await cursor.fetchall():
                projects[row["project_id"]]["sessions"].append(dict(row))
        for thread in await thread_rows(store, request.state.user_id):
            projects[thread["project_id"]]["threads"].append(thread)
    return list(projects.values())


@router.post("", status_code=201)
async def create_project(body: CreateProject, request: Request) -> dict:
    store = request.app.state.store
    project_id = str(uuid4())
    owner = request.state.user_id
    async with store.transaction():
        if body.request_id:
            # A lost response must not create a second lead. Keep no duplicate
            # copy of user memory and do not resurrect deleted projects.
            request_key = f"{owner or ''}:{body.request_id}"
            signature = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
            receipt = await store._one(
                "SELECT project_id,body_hash FROM project_creations WHERE request_key=?",
                (request_key,),
            )
            if receipt:
                if not receipt["project_id"] or receipt["body_hash"] != signature:
                    raise AgentError("request_id_conflict", "该创建请求编号已使用。", 409)
                return await overview(store, receipt["project_id"], owner)
        body.validate_location(request)
        await store.db.execute(
            "INSERT INTO projects(id, owner_id, name) VALUES(?,?,?)",
            (project_id, owner, body.name),
        )
        if body.request_id:
            await store.db.execute(
                "INSERT INTO project_creations(request_key,body_hash,project_id) VALUES(?,?,?)",
                (request_key, signature, project_id),
            )
        if (
            body.coordinated
            or body.goal
            or body.memory
            or body.instructions
            or body.directory
            or body.host_id != "local"
        ):
            await initialize_lead(
                store,
                project_id,
                request.state.user_id,
                body.name,
                body.goal,
                body.memory,
                body.auto_review,
                body.host_id,
                body.directory,
                body.instructions,
            )
        return await overview(store, project_id, request.state.user_id)


@router.get("/{project_id}/overview")
async def project_overview(project_id: UUID, request: Request) -> dict:
    store = request.app.state.store
    async with store.lock:
        return await overview(store, str(project_id), request.state.user_id)


async def set_name(store: "Store", key: str, name: str) -> None:
    await store.db.execute("UPDATE projects SET name=? WHERE id=?", (name, key))
    await store.db.execute(
        "UPDATE sessions SET title=? WHERE id=(SELECT lead_id FROM project_leads "
        "WHERE project_id=?)",
        (name, key),
    )


@router.put("/{project_id}/overview")
async def update_project(project_id: UUID, body: UpdateProject, request: Request) -> dict:
    from chemistry_agent.projects.locations import bind_lead
    from chemistry_agent.storage.store import utc_now

    store, key, owner = request.app.state.store, str(project_id), request.state.user_id
    async with store.transaction():
        await require_project(store, key, owner)
        lead = await store._one("SELECT * FROM project_leads WHERE project_id=?", (key,))
        if body.revision != (lead["revision"] if lead else 0):
            raise changed()
        await set_name(store, key, body.name)
        if not lead:
            body.validate_location(request)
            await initialize_lead(
                store,
                key,
                owner,
                body.name,
                body.goal,
                body.memory,
                body.auto_review,
                body.host_id,
                body.directory,
                body.instructions,
            )
        else:
            # A location-only edit must not erase live project memory, or vice versa.
            for field in ("goal", "memory", "auto_review", "directory", "host_id", "instructions"):
                if field not in body.model_fields_set:
                    setattr(body, field, lead[field])
            moved = (body.host_id, body.directory) != (lead["host_id"], lead["directory"])
            if moved:
                await require_idle(store, key)
                body.validate_location(request)
            edited = (body.goal, body.memory) != (lead["goal"], lead["memory"])
            await store.db.execute(
                "UPDATE project_leads SET goal=?,memory=?,auto_review=?,host_id=?,directory=?,"
                "instructions=?,updated_at=?,updated_by=?,editor_run='',revision=revision+1 "
                "WHERE project_id=?",
                (
                    body.goal,
                    body.memory,
                    body.auto_review,
                    body.host_id,
                    body.directory,
                    body.instructions,
                    utc_now() if edited else lead["updated_at"],
                    "user" if edited else lead["updated_by"],
                    key,
                ),
            )
            if moved:
                await bind_lead(store, lead["lead_id"], initial=False)
        return await overview(store, key, owner)


@router.patch("/{project_id}")
async def rename_project(project_id: UUID, body: ProjectName, request: Request) -> dict:
    store = request.app.state.store
    async with store.transaction():
        await require_project(store, str(project_id), request.state.user_id)
        await set_name(store, str(project_id), body.name)
        await store.db.execute(
            "UPDATE project_leads SET revision=revision+1,editor_run='' WHERE project_id=?",
            (str(project_id),),
        )
    return {"id": str(project_id), "name": body.name}


@router.delete("/{project_id}", status_code=204)
async def delete_project(
    project_id: UUID,
    request: Request,
    revision: int = Query(default=0, ge=0),
    materials: int = Query(default=0, ge=0),
) -> None:
    from chemistry_agent.projects.messages import deliver_messages

    store, key = request.app.state.store, str(project_id)
    async with store.transaction():
        await require_project(store, key, request.state.user_id)
        lead = await store._one("SELECT revision FROM project_leads WHERE project_id=?", (key,))
        # Older clients know folders only. Their confirmation cannot cover
        # a newly enabled lead or a subsequent change to project memory.
        if revision != (lead["revision"] if lead else 0):
            raise changed()
        if materials != await material_revision(store, key):
            raise AgentError("space_changed", "资料空间已更新，请刷新项目后再操作。", 409)
        await require_idle(store, key)
        if lead:
            # Preserve already accepted events in the surviving conversations
            # even if deletion races the background outbox consumer.
            await deliver_messages(store, project_id=key)
            await request.app.state.project_service.deliver_reports(project_id=key)
        await store.db.execute("DELETE FROM projects WHERE id=?", (key,))


@router.put("/sessions/{session_id}", status_code=204)
async def assign_session(session_id: UUID, body: ProjectAssignment, request: Request) -> None:
    store = request.app.state.store
    async with store.transaction():
        row = await store._one(
            "SELECT id FROM sessions WHERE id=? AND owner_id IS ?",
            (str(session_id), request.state.user_id),
        )
        if row is None:
            raise AgentError("session_not_found", "会话不存在。", 404)
        if body.project_id:
            await require_project(store, str(body.project_id), request.state.user_id)
        bound = await store._one(
            "SELECT project_id FROM project_leads WHERE lead_id=? UNION ALL "
            "SELECT project_id FROM project_threads WHERE session_id=?",
            (str(session_id), str(session_id)),
        )
        if bound:
            if bound["project_id"] == str(body.project_id):
                return
            raise AgentError("project_managed", "主对话与任务线程不能移出所属项目。", 409)
        await store.db.execute(
            "DELETE FROM project_sessions WHERE session_id=?", (str(session_id),)
        )
        if body.project_id:
            await store.db.execute(
                "INSERT INTO project_sessions(session_id, project_id) VALUES(?,?)",
                (str(session_id), str(body.project_id)),
            )
