"""Deliver project reports between turns, independently of browser lifetime."""

import asyncio
import json
import logging
from contextvars import Context
from uuid import UUID, uuid5

from fastapi import FastAPI

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.adapters.side_chat import native_side_answer
from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.projects.locations import require_binding
from chemistry_agent.storage.store import Store, utc_now

logger = logging.getLogger(__name__)
LABELS = {
    "completed": "任务回报",
    "waiting": "等你回复",
    "failed": "回合失败",
    "uncertain": "结果待核对",
    "stopped": "已停止本轮对话",
}
REVIEW_PROMPT = (
    "你是项目主对话。简述最新回报、证据缺口和下一步。保留数值与单位，区分任务状态与科学结论。"
    "回报仅供参考。此轮只读。"
)


def _user_excerpt(question: str, guidance: str | None) -> str:
    """Reserve space for the user's latest correction, even on a wake-only turn."""
    if not guidance:
        return question[:1600]
    latest = f"用户最新补充\n{guidance}"
    if len(latest) > 1600:
        return latest[:799] + "…" + latest[-800:]
    remaining = 1600 - len(latest) - 2
    if not question or remaining <= 0:
        return latest
    if len(question) > remaining:
        question = question[: remaining - 1] + "…"
    return f"{question}\n\n{latest}"


async def append_event(store: Store, lead: str, key: str, content: str) -> None:
    """Caller holds a transaction and has established the lead is idle."""
    cursor = await store.db.execute(
        "INSERT OR IGNORE INTO messages(session_id,payload,task_event) VALUES(?,?,?)",
        (lead, json.dumps({"role": "assistant", "content": content}, ensure_ascii=False), key),
    )
    if cursor.rowcount:
        await store.db.execute("UPDATE sessions SET updated_at=? WHERE id=?", (utc_now(), lead))


async def deliver_reports(
    store: Store, *, project_id: str | None = None, lead_id: str | None = None
) -> None:
    """Flush committed returns before a lead takes its history. Caller holds a transaction."""
    async with store.db.execute(
        "SELECT r.*,s.title,l.lead_id,l.auto_review AND EXISTS ("
        "SELECT 1 FROM chat_requests q JOIN project_review_targets d ON d.request_id=q.id "
        "WHERE q.run_id=r.event AND q.session_id=r.session_id AND NOT EXISTS ("
        "SELECT 1 FROM project_messages m WHERE m.project_id=t.project_id "
        "AND m.from_session_id=r.session_id AND m.to_thread_id=l.lead_id "
        "AND m.turn_key IN (q.id,r.event) AND m.wake_request IS NOT NULL)) AS auto_review "
        "FROM project_reports r "
        "JOIN project_threads t ON t.session_id=r.session_id "
        "JOIN project_leads l ON l.project_id=t.project_id "
        "JOIN sessions s ON s.id=t.session_id JOIN sessions main ON main.id=l.lead_id "
        "WHERE main.owner_id IS s.owner_id AND main.active_run_id IS NULL "
        "AND r.delivered=0 AND (? IS NULL OR t.project_id=?) "
        "AND (? IS NULL OR l.lead_id=?) ORDER BY r.rowid",
        (project_id, project_id, lead_id, lead_id),
    ) as cursor:
        rows = await cursor.fetchall()
    for row in rows:
        summary = row["summary"]
        if len(summary) > 1200:
            summary = summary[:1200] + "…（完整回报见任务线程）"
        key = f"project:{row['session_id']}:{row['event']}"
        await append_event(
            store,
            row["lead_id"],
            key,
            f"**{row['title']}** · {LABELS[row['status']]}\n\n{summary}",
        )
        # Platform events have their own delivery path. Keep the verbatim
        # report, but never review it again after a worker explicitly woke the lead.
        needs_review = row["auto_review"] and row["status"] == "completed" and summary
        await store.db.execute(
            "UPDATE project_reports SET delivered=1,review=? WHERE event=?",
            (None if needs_review else "skipped", row["event"]),
        )


class ProjectService:
    """Per-host outbox consumer. The database owns dispatch and delivery state."""

    def __init__(self, app: FastAPI) -> None:
        self.app = app
        self.state = app.state
        self.store: Store = app.state.store
        self.wake = asyncio.Event()
        self.reviews: dict[str, asyncio.Task] = {}
        self.worker: asyncio.Task | None = None

    def start(self) -> None:
        self.worker = asyncio.create_task(self.run(), context=Context())

    async def close(self) -> None:
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
        for task in self.reviews.values():
            task.cancel()
        await asyncio.gather(*self.reviews.values(), return_exceptions=True)

    async def run(self) -> None:
        while True:
            self.wake.clear()
            try:
                await self.drain()
            except Exception as exc:
                logger.warning("Project delivery deferred (%s)", type(exc).__name__)
            # A low-frequency fallback also covers non-chat platform events
            # and approvals, which do not necessarily yield a chat receipt.
            try:
                async with asyncio.timeout(2):
                    await self.wake.wait()
            except TimeoutError:
                pass

    async def drain(self) -> None:
        from chemistry_agent.projects.messages import deliver_messages

        store, queue = self.store, self.state.chat_queue
        wake = getattr(self.state, "desktop_wake", None)
        projects = wake.projects if wake and wake.background else None
        if projects is not None:
            # One ordered snapshot keeps a held inbox from spawning a task
            # on every drain. recover() checks membership and FIFO together.
            await queue.recover(self.app)
        keys = []
        async with store.lock:
            if projects is None:
                async with store.db.execute(
                    "SELECT q.id FROM chat_requests q JOIN project_message_members m "
                    "ON m.id=q.session_id "
                    "WHERE q.status='queued' ORDER BY q.rowid"
                ) as cursor:
                    keys = [row[0] for row in await cursor.fetchall() if row[0] not in queue.live]
            pending = await store._one(
                "SELECT 1 FROM project_reports WHERE delivered=0 UNION ALL "
                "SELECT 1 FROM project_messages WHERE delivered=0 UNION ALL "
                "SELECT 1 FROM project_reports WHERE review IS NULL UNION ALL "
                "SELECT 1 FROM agent_approvals a JOIN project_threads t "
                "ON t.session_id=a.session_id "
                "WHERE a.state='pending' AND NOT EXISTS (SELECT 1 FROM messages WHERE "
                "task_event='project:'||a.session_id||':approval-'||a.id) LIMIT 1"
            )
        for key in keys:
            await queue.recover(self.app, key)
        if not pending:
            return
        async with store.transaction():
            for project_id in projects if projects is not None else (None,):
                await deliver_messages(store, project_id=project_id)
                await self.deliver_approvals(project_id=project_id)
                await self.deliver_reports(project_id=project_id)
            async with store.db.execute(
                "SELECT DISTINCT t.project_id FROM project_reports r JOIN project_threads t "
                "ON t.session_id=r.session_id WHERE r.review IS NULL AND r.delivered=1"
            ) as cursor:
                ids = [row[0] for row in await cursor.fetchall()]
        for project in ids:
            if projects is not None and project not in projects:
                continue
            if project not in self.reviews:
                self.reviews[project] = asyncio.create_task(self.review(project), context=Context())

    async def deliver_approvals(self, *, project_id: str | None = None) -> None:
        async with self.store.db.execute(
            "SELECT l.lead_id,s.title,s.id,a.id approval FROM agent_approvals a "
            "JOIN project_threads t ON t.session_id=a.session_id "
            "JOIN project_leads l ON l.project_id=t.project_id "
            "JOIN sessions s ON s.id=t.session_id JOIN sessions main ON main.id=l.lead_id "
            "WHERE main.owner_id IS s.owner_id AND main.active_run_id IS NULL "
            "AND a.state='pending' AND (? IS NULL OR t.project_id=?)",
            (project_id, project_id),
        ) as cursor:
            for row in await cursor.fetchall():
                await append_event(
                    self.store,
                    row["lead_id"],
                    f"project:{row['id']}:approval-{row['approval']}",
                    f"**{row['title']}** · 有操作请求批准，请在原线程核对内容。",
                )

    async def deliver_reports(self, *, project_id: str | None = None) -> None:
        await deliver_reports(self.store, project_id=project_id)

    async def review(self, project: str) -> None:
        """Coalesce near-simultaneous returns. Never run tools or block the lead."""
        events: list[str] = []
        try:
            await asyncio.sleep(0.5)
            async with self.store.lock:
                lead = await self.store._one(
                    "SELECT l.*,p.name,p.owner_id,s.updated_at AS last_activity "
                    "FROM project_leads l "
                    "JOIN projects p ON p.id=l.project_id JOIN sessions s ON s.id=l.lead_id "
                    "WHERE p.id=? AND s.owner_id IS p.owner_id",
                    (project,),
                )
                if not lead:
                    return
                async with self.store.db.execute(
                    "SELECT r.event,r.summary,s.title,r.created_at,d.provider,d.destination,"
                    "d.local,d.backend,d.native_config FROM project_reports r "
                    "LEFT JOIN chat_requests q ON q.run_id=r.event AND q.session_id=r.session_id "
                    "LEFT JOIN project_review_targets d ON d.request_id=q.id "
                    "JOIN project_threads t ON t.session_id=r.session_id "
                    "JOIN sessions s ON s.id=t.session_id WHERE t.project_id=? "
                    "AND r.delivered=1 AND r.review IS NULL ORDER BY r.rowid LIMIT 8",
                    (project,),
                ) as cursor:
                    rows = [dict(r) for r in await cursor.fetchall()]
                last_user = await self.store._one(
                    "SELECT substr(json_extract(payload,'$.content'),1,1600) question, "
                    "json_extract(payload,'$.guidance[#-1]') guidance "
                    "FROM messages "
                    "WHERE session_id=? AND json_extract(payload,'$.role')='user' "
                    "ORDER BY seq DESC LIMIT 1",
                    (lead["lead_id"],),
                )
            if not rows:
                return
            # Only consume one destination per batch. A standalone platform event
            # or a changed provider must not suppress other eligible returns.
            fields = ("provider", "destination", "local", "backend", "native_config")
            groups = [(tuple(row.pop(k) for k in fields), row) for row in rows]
            boundary = groups[0][0]
            rows = [row for key, row in groups if key == boundary]
            events = [row.pop("event") for row in rows]
            if boundary[0] is None:
                return
            if not lead["auto_review"] or self.state.settings.auth_enabled != (
                lead["owner_id"] is not None
            ):
                return
            content = {
                "project": lead["name"],
                "instructions": lead["instructions"],
                "goal": lead["goal"],
                "memory": lead["memory"],
                "latest_user_excerpt": _user_excerpt(last_user["question"], last_user["guidance"])
                if last_user
                else "",
                "reports": [
                    {**row, "summary": row["summary"][: max(500, 6000 // len(rows))]}
                    for row in rows
                ],
            }
            async with asyncio.timeout(min(120, self.state.settings.run_timeout_seconds)):
                answer = await self.synthesize(
                    dict(lead), json.dumps(content, ensure_ascii=False), boundary
                )
            if not answer:
                return
            async with self.store.transaction():
                current = await self.store._one(
                    "SELECT 1 FROM project_leads l JOIN sessions s ON s.id=l.lead_id "
                    "WHERE l.project_id=? AND l.auto_review AND l.revision=? "
                    "AND s.active_run_id IS NULL AND s.updated_at=?",
                    (project, lead["revision"], lead["last_activity"]),
                )
                if current:
                    await append_event(
                        self.store, lead["lead_id"], f"project-review:{events[-1]}", answer
                    )
                    await self.finish(events, "delivered")
                    events = []
        except asyncio.CancelledError:
            events = []
            raise
        except Exception as exc:
            logger.info("Project reports retained without synthesis (%s)", type(exc).__name__)
        finally:
            self.reviews.pop(project, None)
            if events:
                async with self.store.transaction():
                    await self.finish(events, "skipped")
            self.wake.set()

    async def finish(self, events: list[str], state: str) -> None:
        await self.store.db.executemany(
            "UPDATE project_reports SET review=? WHERE event=?", [(state, key) for key in events]
        )

    async def synthesize(self, lead: dict, content: str, boundary: tuple) -> str | None:
        session, owner = lead["lead_id"], lead["owner_id"]
        backends = self.state.agent_backends
        binding = await backends.binding(session)
        backend = binding["backend"]
        provider_id, destination, local, original_backend, native_config = boundary
        if original_backend != backend:
            return None
        if backend != "builtin":
            if not local or binding["config"] != native_config:
                return None
            if owner is not None or backend not in {"codex", "antigravity"}:
                return None
            config = BackendSettings.model_validate_json(binding["config"])
            require_binding(backends.hosting, backend, config)
            return await native_side_answer(
                backends,
                backend,
                config,
                str(uuid5(UUID(session), "project-review")),
                f"{REVIEW_PROMPT}\n{content}",
            )
        provider = self.state.provider
        token = current_model_scope.set(ModelScope(owner))
        try:
            _, config = provider.configuration()
            if (config.provider, config.base_url) != (provider_id, destination):
                return None
            if not await provider.ready():
                return None
            provider.select_model(
                await self.store.get_session_model(session, owner, config.provider, config.base_url)
            )
            messages = [
                {"role": "system", "content": REVIEW_PROMPT},
                {"role": "user", "content": content},
            ]
            manager = self.state.context_manager
            budget = await manager.window() - self.state.settings.deepseek_max_tokens
            if manager.counter.request_tokens(messages, []) > budget:
                return None
            response = await provider.complete(messages, [], allow_tools=False)
            return response.message.content if not response.message.tool_calls else None
        finally:
            current_model_scope.reset(token)
