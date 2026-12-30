"""Durable chat receipts; inference continues independently of the browser connection."""

import asyncio
import json
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from typing import Any

import aiosqlite
from starlette.requests import Request

from chemistry_agent.agents.adapters.groups import transcript
from chemistry_agent.agents.model_runtime import ModelScope, ProviderRouter, current_model_scope
from chemistry_agent.agents.runtime.checkpoint import (
    UNCERTAIN,
    UNSTARTED_CHECKPOINT,
    VALID_CHECKPOINT,
    Checkpoint,
    current_checkpoint,
)
from chemistry_agent.agents.runtime.live import LiveAnswer
from chemistry_agent.compute.routes import local_service
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import ChatRequest
from chemistry_agent.storage.store import Store, utc_now

# During a menu wake only the generated prefix of each project's inbox is
# runnable. A user message cannot run unseen, and its successors cannot pass it.
_BACKGROUND_QUEUE = """
WITH inbox AS (
    SELECT q.id,q.session_id,m.project_id,m.lead_id,q.rowid AS position,
           d.request_id IS NOT NULL AS admitted,
           min(CASE WHEN d.request_id IS NULL THEN q.rowid END)
               OVER (PARTITION BY q.session_id) AS first_hold
    FROM project_message_members m JOIN chat_requests q ON q.session_id=m.id
    LEFT JOIN project_dispatches d ON d.request_id=q.id AND d.project_id=m.project_id
    WHERE m.owner_id IS NULL AND q.status='queued'
      AND m.project_id IN (SELECT value FROM json_each(?))
)
"""


class ChatQueue:
    def __init__(
        self, store: Store, execute: Callable[..., Awaitable[Any]], provider: ProviderRouter
    ) -> None:
        self.store = store
        self.execute = execute
        self.provider = provider
        self.live: dict[str, LiveAnswer] = {}
        self.closing = False
        self.claimed: set[str] = set()
        self.tasks: set[asyncio.Task] = set()
        self.request_tasks: dict[str, asyncio.Task] = {}
        self.project_slots: dict[str, asyncio.Semaphore] = {}
        self.project_progress: dict[str, asyncio.Event] = {}
        self.session_locks: dict[str, asyncio.Lock] = {}
        self.account_locks: dict[str | None, asyncio.Lock] = {}

    async def insert_receipt(
        self,
        identifier: str,
        session: str,
        body: ChatRequest,
        local: bool,
        provider: str,
        destination: str,
    ) -> None:
        """Persist a new turn and its execution boundary in the caller's transaction."""
        await self.store.db.execute(
            "INSERT INTO chat_requests(id,session_id,body,status,created_at) "
            "VALUES (?,?,?,'queued',?)",
            (identifier, session, self.encode(body), utc_now()),
        )
        group = await self.store._one(
            "SELECT members FROM conversation_groups WHERE session_id=?", (session,)
        )
        roster = json.loads(group["members"]) if group else []
        snapshot = (
            json.dumps({"group": {"members": roster, "completed": [], "queued": True}})
            if roster
            else None
        )
        await self.store.db.execute(
            "INSERT INTO chat_checkpoints(request_id,local,provider,destination,payload) "
            "VALUES(?,?,?,?,?)",
            (identifier, local, provider, destination, snapshot),
        )
        # A review is a new inference after the worker checkpoint has been
        # removed. Fence it to the original destination and lead binding.
        await self.store.db.execute(
            "INSERT INTO project_review_targets "
            "SELECT ?,?,?,?,coalesce(b.backend,'builtin'),b.config FROM project_threads t "
            "JOIN project_leads l ON l.project_id=t.project_id "
            "LEFT JOIN agent_bindings b ON b.session_id=l.lead_id "
            "WHERE t.session_id=? AND l.auto_review",
            (identifier, provider, destination, local, session),
        )

    @staticmethod
    def encode(body: ChatRequest) -> str:
        return json.dumps(body.model_dump(mode="json", exclude_unset=True), sort_keys=True)

    @staticmethod
    def decode(row: aiosqlite.Row) -> ChatRequest:
        """Never route a persisted payload to a different conversation."""
        body = ChatRequest.model_validate_json(row["body"])
        if str(body.session_id) != row["session_id"]:
            raise ValueError("Mismatched request session")
        return body

    async def enqueue(
        self,
        identifier: str,
        body: ChatRequest,
        request: Request,
        retry: bool,
        *,
        answering: str | None = None,
    ) -> dict:
        session = str(body.session_id)
        encoded = self.encode(body)
        user_id, config = self.provider.configuration()
        try:
            local_service(request)
            local = True
        except AgentError:
            local = False
        async with self.store.transaction():
            if not await self.store._one(
                "SELECT 1 FROM sessions WHERE id=? AND owner_id IS ?",
                (session, request.state.user_id),
            ):
                raise AgentError("session_not_found", "会话不存在。", 404)
            if await self.store._one(
                "SELECT 1 FROM task_agent_sessions WHERE session_id=?", (session,)
            ):
                raise AgentError("task_session_managed", "任务线程由方案事件接续。", 409)
            existing = await self.store._one(
                "SELECT * FROM chat_requests WHERE id=?", (identifier,)
            )
            if existing:
                if existing["session_id"] != session or existing["body"] != encoded:
                    raise AgentError("request_id_conflict", "此消息编号已用于另一条消息。", 409)
                if not retry or existing["status"] != "failed":
                    return self.public(existing)
                # Deleting a project keeps its chats, but a failed assignment
                # must never be replayed there as an ordinary user prompt.
                if await self.store._one(
                    "SELECT 1 FROM project_dispatches d WHERE d.request_id=? AND NOT EXISTS "
                    "(SELECT 1 FROM project_message_members m "
                    "WHERE m.project_id=d.project_id AND m.id=?)",
                    (identifier, session),
                ):
                    raise AgentError("project_removed", "原项目已移除，请发送新的消息。", 409)
                await self.store.db.execute(
                    "UPDATE chat_requests SET status='queued',run_id=NULL,error=NULL WHERE id=?",
                    (identifier,),
                )
                await self.store.db.execute(
                    "INSERT OR IGNORE INTO chat_checkpoints(request_id,local,provider,destination) "
                    "VALUES(?,?,?,?)",
                    (identifier, local, config.provider, config.base_url),
                )
            else:
                if answering:
                    current = await self.store._one(
                        "SELECT 1 FROM pending_chat_questions WHERE session_id=? AND question_id=?",
                        (session, answering),
                    )
                    if not current:
                        raise AgentError("question_superseded", "会话已继续，请查看最新方案。", 409)
                await self.insert_receipt(
                    identifier, session, body, local, config.provider, config.base_url
                )
        # Copy request-local state: background work must not write to the HTTP request.
        detached = Request({**request.scope, "state": dict(request.scope.get("state", {}))})
        detached.state.chat_request_id = identifier
        self.schedule(identifier, body, detached, ModelScope(user_id, config.model_copy(deep=True)))
        return {"id": identifier, "session_id": session, "status": "queued"}

    def schedule(
        self, identifier: str, body: ChatRequest, request: Request, scope: ModelScope
    ) -> None:
        if identifier in self.live:
            return
        self.live[identifier] = LiveAnswer()
        token = current_model_scope.set(scope)
        try:
            task = asyncio.create_task(self.run(identifier, body, request))
        finally:
            current_model_scope.reset(token)
        self.tasks.add(task)
        self.request_tasks[identifier] = task

        def release(done: asyncio.Task) -> None:
            self.tasks.discard(done)
            if waiting := self.project_progress.pop(str(body.session_id), None):
                waiting.set()
            if self.request_tasks.get(identifier) is done:
                self.request_tasks.pop(identifier)
                # Cancellation may precede entry into run().
                if identifier in self.live:
                    self.live.pop(identifier).close()

        task.add_done_callback(release)

    def cancel(self, identifier: str) -> None:
        """Only cancel after a terminal receipt is committed by the caller."""
        if task := self.request_tasks.get(identifier):
            task.cancel()

    async def background_blocked(self, projects: set[str]) -> bool:
        """Tell the desktop about handoffs that need a foreground queue drain."""
        async with self.store.lock:
            row = await self.store._one(
                _BACKGROUND_QUEUE
                + "SELECT 1 FROM inbox WHERE (admitted AND position>first_hold) OR "
                "(NOT admitted AND EXISTS (SELECT 1 FROM continuation_items i "
                "WHERE i.project_id=inbox.project_id AND i.request_id IS NULL "
                "AND i.status IN ('observed','running','blocked') "
                "AND inbox.session_id IN (i.session_id,inbox.lead_id))) LIMIT 1",
                (json.dumps(sorted(projects)),),
            )
        return row is not None

    async def recover(self, app, identifier: str | None = None) -> None:
        """Replay persisted receipts in FIFO order using their original security boundary."""
        wake = getattr(app.state, "desktop_wake", None)
        condition = "AND r.id=? " if identifier else ""
        args = (identifier,) if identifier else ()
        if wake and wake.background:
            condition += (
                "AND r.id IN (" + _BACKGROUND_QUEUE + "SELECT id FROM inbox WHERE admitted AND "
                "(first_hold IS NULL OR position<first_hold)) "
            )
            args += (json.dumps(sorted(wake.projects)),)
        async with (
            self.store.lock,
            self.store.db.execute(
                "SELECT r.*,s.owner_id,c.local,c.provider,c.destination,m.scheduled_at "
                "FROM chat_requests r "
                "JOIN sessions s ON s.id=r.session_id LEFT JOIN chat_checkpoints c "
                "ON c.request_id=r.id LEFT JOIN monitor_occurrences m ON m.request_id=r.id "
                "WHERE r.status='queued' " + condition + "ORDER BY r.rowid",
                args,
            ) as cursor,
        ):
            rows = await cursor.fetchall()
        for row in rows:
            if row["id"] in self.live:
                continue
            owner = row["owner_id"]
            if app.state.settings.auth_enabled != (owner is not None):
                await self.fail(row["id"], "工作区登录模式已改变，请核对原消息。")
                continue
            if row["scheduled_at"] is not None and not (
                app.state.settings.automation_enabled and app.state.settings.platform_agent_enabled
            ):
                await self.fail(row["id"], "定时唤醒已停用。")
                continue
            try:
                body = self.decode(row)
            except ValueError:
                await self.fail(row["id"], "已保存的消息格式或归属异常，请核对后重新发送。")
                continue
            try:
                config = self.provider.store.load(owner)
            except AgentError as exc:
                await self.fail(row["id"], exc.message)
                continue
            if row["provider"] and (row["provider"], row["destination"]) != (
                config.provider,
                config.base_url,
            ):
                await self.fail(row["id"], "模型服务地址已改变；请确认之后再重试。")
                continue
            peer = "127.0.0.1" if row["local"] else "unknown"
            request = Request(
                {
                    "type": "http",
                    "app": app,
                    "scheme": "http",
                    "path": "/chat",
                    "headers": [],
                    "server": (peer, 80),
                    "client": (peer, 0),
                    "query_string": b"",
                    "state": {"user_id": owner, "chat_request_id": row["id"]},
                }
            )
            if row["provider"] is None:
                async with self.store.transaction():
                    await self.store.db.execute(
                        "INSERT INTO chat_checkpoints(request_id,local,provider,destination) "
                        "VALUES(?,?,?,?)",
                        (row["id"], False, config.provider, config.base_url),
                    )
            self.schedule(row["id"], body, request, ModelScope(owner, config))

    @staticmethod
    def public(row: aiosqlite.Row) -> dict:
        if row["body"] is None:
            return dict(row)
        try:
            body = ChatQueue.decode(row).model_dump(mode="json", exclude_unset=True)
        except ValueError:
            return {**dict(row), "body": {"message": ""}, "retryable": False, "editable": False}
        return {**dict(row), "body": body}

    async def list(self, session: str, owner: str | None, *, compact: bool = False) -> dict:
        async with self.store.lock:
            state = await self.store._one(
                "SELECT active_run_id,updated_at FROM sessions WHERE id=? AND owner_id IS ?",
                (session, owner),
            )
            if state is None:
                raise AgentError("session_not_found", "会话不存在。", 404)
            async with self.store.db.execute(
                "SELECT q.id,q.session_id,q.created_at,q.run_id,q.status,q.error,"
                "r.started_at,r.finished_at,"
                "CASE WHEN q.status IN ('failed','uncertain') THEN "
                "(SELECT json_group_array(json_object("
                "'member_id',json_extract(value,'$.member_id'),"
                "'name',json_extract(value,'$.name'),'answer',json_extract(value,'$.answer'),"
                "'handoff',json_extract(value,'$.handoff'))) "
                "FROM json_each(c.payload,'$.group.completed') WHERE type='object') "
                "END AS partial_group,"
                "json_type(c.payload,'$.group') IS NOT NULL AS grouped,"
                "CASE WHEN q.status='queued' AND c.request_id IS NOT NULL "
                f"AND {UNSTARTED_CHECKPOINT} "
                "AND NOT EXISTS (SELECT 1 FROM project_dispatches d WHERE d.request_id=q.id) "
                "THEN NOT EXISTS(SELECT 1 FROM messages m WHERE m.session_id=q.session_id "
                "AND json_extract(m.payload,'$.role')='tool' AND instr(m.payload,q.id)>0) "
                "ELSE 0 END AS editable,"
                "CASE WHEN q.status!='completed' AND json_type(c.payload,'$.steps')='array' "
                "THEN json_extract(c.payload,'$.steps') "
                "END AS steps,"
                "(SELECT json_group_array(json_object('name', json_extract(value,'$.name'), "
                "'success',json_extract(value,'$.success'))) FROM json_each("
                "CASE WHEN q.status='running' THEN c.payload END,'$.calls') "
                "WHERE type='object') AS activity,"
                "CASE WHEN q.status='completed' AND ? THEN NULL ELSE q.body END AS body "
                "FROM chat_requests q LEFT JOIN runs r ON r.id=q.run_id "
                f"LEFT JOIN chat_checkpoints c ON c.request_id=q.id AND {VALID_CHECKPOINT} "
                "WHERE q.session_id=? AND (q.status IN ('queued','running') OR "
                "q.rowid IN (SELECT rowid FROM chat_requests WHERE session_id=? "
                "ORDER BY rowid DESC LIMIT 100)) "
                "ORDER BY q.rowid DESC",
                (compact, session, session),
            ) as cursor:
                rows = await cursor.fetchall()
            async with self.store.db.execute(
                "SELECT g.* FROM chat_guidance g WHERE g.request_id IN (SELECT value FROM "
                "json_each(?)) ORDER BY g.rowid",
                (json.dumps([row["id"] for row in rows]),),
            ) as cursor:
                guidance = {}
                for note in await cursor.fetchall():
                    guidance.setdefault(note["request_id"], []).append(dict(note))
        receipts = [self.public(row) for row in reversed(rows)]
        for item in receipts:
            item["partial_group"] = json.loads(item["partial_group"] or "[]")
            item["partial_answer"] = transcript(item["partial_group"]) or None
            preview = self.live.get(item["id"])
            item["grouped"] = bool(item["grouped"])
            item["editable"] = bool(item["editable"]) and item["id"] not in self.claimed
            item["guidance"] = guidance.get(item["id"], [])
            item["native_steer"] = bool(getattr(preview, "steer", None))
            for note in item["guidance"]:
                if note["status"] == "pending" and item["status"] not in {"queued", "running"}:
                    note["status"] = "expired"
            item["steps"] = (
                preview.steps if preview and preview.steps else json.loads(item["steps"] or "[]")
            )
            item["tools"] = [
                {"name": call["name"], "success": bool(call["success"])}
                for call in json.loads(item.pop("activity"))
            ]
        return {**dict(state), "requests": receipts}

    async def wait_for_project_turn(self, identifier: str, session: str) -> None:
        """Respect durable order even when the HTTP and project consumers race.

        Do not reserve the session, account or project execution slot while
        waiting. A predecessor may have committed before it even has a task.
        """
        while True:
            async with self.store.lock:
                prior = await self.store._one(
                    "SELECT 1 FROM chat_requests me JOIN chat_requests older "
                    "ON older.session_id=me.session_id WHERE me.session_id=? AND me.id=? "
                    "AND EXISTS (SELECT 1 FROM project_message_members WHERE id=me.session_id) "
                    "AND me.status='queued' AND older.rowid<me.rowid "
                    "AND older.status IN ('queued','running') LIMIT 1",
                    (session, identifier),
                )
                if not prior:
                    return
                changed = self.project_progress.setdefault(session, asyncio.Event())
            # Also handle withdrawals before admission and failed recovery checks.
            try:
                async with asyncio.timeout(1):
                    await changed.wait()
            except TimeoutError:
                pass

    async def run(self, identifier: str, body: ChatRequest, request: Request) -> None:
        session = str(body.session_id)
        lock = self.session_locks.setdefault(session, asyncio.Lock())
        checkpoint_token = current_checkpoint.set(Checkpoint(self.store, identifier))
        request.state.live_answer = self.live[identifier]
        try:
            await self.wait_for_project_turn(identifier, session)
            async with lock:
                user_id, config = self.provider.configuration()
                # ChatGPT inference is serialized per account. Queue complete turns before
                # begin_run/its timeout, rather than interleaving five turns behind that lock.
                binding = await request.app.state.agent_backends.binding(session)
                slot = (
                    self.account_locks.setdefault(user_id, asyncio.Lock())
                    if config.provider == "chatgpt" and binding["backend"] == "builtin"
                    else asyncio.Lock()
                )
                async with self.store.lock:
                    worker = await self.store._one(
                        "SELECT project_id FROM project_threads WHERE session_id=?", (session,)
                    )
                capacity = (
                    self.project_slots.setdefault(worker["project_id"], asyncio.Semaphore(4))
                    if worker
                    else nullcontext()
                )
                async with capacity, slot:
                    async with self.store.lock:
                        row = await self.store._one(
                            "SELECT status,body,session_id FROM chat_requests WHERE id=?",
                            (identifier,),
                        )
                        if not row or row["status"] != "queued":
                            return
                        self.claimed.add(identifier)
                        body = self.decode(row)
                    while True:
                        try:
                            await self.execute(body, request)
                            return
                        except AgentError as exc:
                            if exc.code != "session_busy":
                                raise
                            # Legacy chat/submission can own this session temporarily.
                            await asyncio.sleep(0.5)
        except asyncio.CancelledError:
            # Only server shutdown has a startup pass to reclaim this lease.
            # An individual cancelled task must not block later turns forever.
            # fail() preserves explicit stops and uncertain tool outcomes.
            if not self.closing:
                await self.fail(identifier, "本轮意外中断，消息已保存，可重试。")
            raise
        except AgentError as exc:
            await self.fail(identifier, exc.message, code=exc.code)
        except Exception:
            await self.fail(identifier, "本轮处理失败，消息已保存，可点击重试。")

        finally:
            self.claimed.discard(identifier)
            current_checkpoint.reset(checkpoint_token)
            self.live.pop(identifier).close()
            if service := getattr(request.app.state, "project_service", None):
                service.wake.set()

    async def fail(self, identifier: str, message: str, *, code: str = "") -> None:
        async with self.store.transaction():
            checkpoint = await self.store._one(
                "SELECT phase FROM chat_checkpoints WHERE request_id=?", (identifier,)
            )
            uncertain = checkpoint and checkpoint["phase"] == "tools"
            if uncertain:
                message = (
                    "模型服务繁忙（503）。请核对已执行的操作后再试，原消息不会自动重发。"
                    if code == "provider_capacity"
                    else UNCERTAIN
                )
            await self.store.db.execute(
                "UPDATE chat_requests SET status=?,error=? WHERE id=? "
                "AND status IN ('queued','running')",
                (
                    "uncertain" if uncertain else "failed",
                    message,
                    identifier,
                ),
            )

    async def close(self) -> None:
        self.closing = True
        for task in list(self.tasks):
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
