"""Run the regular, single-owner desktop worker only for the projects that woke it."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any

from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.monitoring.continuation_snapshot import (
    BATCH_REQUEST_SECONDS,
    REQUEST_SECONDS,
    AssistantSnapshot,
    write_object,
)

QUIET_SECONDS = 12
VERIFY_SECONDS = 70
RETRY_WINDOW = 5 * 60
logger = logging.getLogger(__name__)


class DesktopWake:
    def __init__(
        self, folder: Path, nonce: str, keys: set[str], projects: set[str], sessions: set[str]
    ) -> None:
        self.folder = folder
        self.nonce = nonce
        self.keys = keys
        self.projects = projects
        self.sessions = sessions
        self.background = True
        self.attention = ""
        self.accepted = False
        self.batch_keys: set[str] = set()
        self.last_heartbeat = 0.0
        self.started = self.last_busy = time.monotonic()
        self._polling = asyncio.Lock()

    @classmethod
    def admit(cls, settings: Any) -> DesktopWake | None:
        """A valid private confirmation must also match the current application ledger."""
        folder = settings.monitor_folder
        if folder is None:
            return None
        snapshot = AssistantSnapshot(folder, settings.platform_path)
        request = snapshot.request()
        if (
            not request
            or not settings.platform_agent_enabled
            or not settings.automation_enabled
            or settings.auth_enabled
        ):
            return None
        if settings.database_path.is_symlink():
            return None
        keys, projects, batch_keys = set(), set(), set()
        try:
            with closing(
                sqlite3.connect(f"{settings.database_path.as_uri()}?mode=ro", uri=True, timeout=1)
            ) as db:
                db.row_factory = sqlite3.Row
                db.execute("BEGIN")
                grouped: dict[str, set[str]] = {}
                for row in db.execute(
                    "SELECT i.*,c.on_failure FROM continuation_items i "
                    "JOIN continuation_policies c ON c.project_id=i.project_id "
                    "JOIN project_leads l ON l.project_id=c.project_id AND l.lead_id=c.lead_id "
                    "JOIN project_message_members m ON m.project_id=l.project_id "
                    "AND m.id=i.session_id "
                    "WHERE c.enabled=1 AND c.paused_until<=? "
                    "AND i.status IN ('watching','observed') "
                    "AND m.owner_id IS NULL AND i.key IN (SELECT value FROM json_each(?))",
                    (time.time(), json.dumps(request["keys"])),
                ):
                    item = {**json.loads(row["data"]), **dict(row)}
                    if item["status"] == "observed" and not db.execute(
                        "SELECT 1 FROM result_policies p WHERE p.project_id=? "
                        "AND json_extract(p.options,'$.enabled')=1 AND p.since<=? "
                        "AND NOT EXISTS (SELECT 1 FROM result_collections r WHERE r.key=? "
                        "AND r.status IN ('ready','partial','failed'))",
                        (item["project_id"], item["at"], item["key"]),
                    ).fetchone():
                        continue
                    evidence = snapshot.confirmation(item)
                    if not evidence or evidence["state"] not in TERMINAL_STATES:
                        continue
                    if item["source"] == "batch":
                        if snapshot.batch_protocol:
                            grouped.setdefault(item["batch_id"], set()).add(item["key"])
                        continue
                    if (
                        not row["on_failure"]
                        and item["source"] == "follow"
                        and (evidence["state"] != "COMPLETED" or evidence.get("exitCode") != "0:0")
                    ):
                        continue
                    keys.add(row["key"])
                    projects.add(row["project_id"])
                # Reconstruct each group from the current private ledger. A stale or edited
                # manifest, partial launch request or missing terminal cannot open a lead.
                for identifier, confirmed in grouped.items():
                    group = db.execute(
                        "SELECT b.project_id,b.total,count(i.key) AS members "
                        "FROM continuation_batches b JOIN continuation_items i "
                        "ON json_extract(i.data,'$.batch_id')=b.id AND i.source='batch' "
                        "AND i.session_id=b.session_id AND i.project_id=b.project_id "
                        "AND i.host=b.host AND i.status='watching' "
                        "JOIN project_leads l ON l.project_id=b.project_id "
                        "AND l.lead_id=b.session_id "
                        "WHERE b.id=? AND b.status IN ('watching','collecting') "
                        "AND b.request_id IS NULL AND b.report_after<=? GROUP BY b.id",
                        (identifier, time.time()),
                    ).fetchone()
                    if group and group["total"] == group["members"] == len(confirmed):
                        keys.update(confirmed)
                        batch_keys.update(confirmed)
                        projects.add(group["project_id"])
                if not keys:
                    return None
                sessions = {
                    r[0]
                    for r in db.execute(
                        "SELECT id FROM project_message_members WHERE owner_id IS NULL "
                        "AND project_id IN (SELECT value FROM json_each(?))",
                        (json.dumps(sorted(projects)),),
                    )
                }
        except (sqlite3.Error, KeyError, ValueError, TypeError, OSError):
            return None
        admitted = cls(folder, request["nonce"], keys, projects, sessions)
        admitted.batch_keys = batch_keys
        return admitted

    def allows(self, session: str) -> bool:
        return not self.background or session in self.sessions

    async def foreground(self, app: Any) -> None:
        """A deliberate reopen converts this same writer into a normal desktop session."""
        if self.background:
            self.background = False
            app.state.job_history.start()
            if app.state.settings.research_memory_enabled:
                app.state.knowledge.sync.start()
            await app.state.chat_queue.recover(app)
            app.state.project_service.wake.set()
            app.state.continuation.changed.set()

    async def status(self, state: Any) -> str:
        async with self._polling:
            if not self.background:
                return "foreground"
            return await self._inspect(state)

    async def resume_receipt(self, state: Any) -> None:
        """Keep the original handshake alive when the user opens the desktop mid-transfer."""
        if self.background or self.accepted:
            return
        lifetime = BATCH_REQUEST_SECONDS if self.batch_keys else REQUEST_SECONDS
        if time.monotonic() - self.started >= lifetime:
            return
        # A final native poll can overlap the first foreground continuation tick.
        async with self._polling:
            if not self.accepted:
                await self._inspect(state)

    async def _inspect(self, state: Any) -> str:
        plans = state.calculation_chat.plans
        now = time.monotonic()
        ids = (json.dumps(sorted(self.sessions)),)
        backlog = await state.chat_queue.background_blocked(self.projects)
        async with state.store.lock:
            approvals = await state.store._one(
                "WITH scope AS (SELECT value AS id FROM json_each(?)), "
                "related(id,parent) AS (SELECT id,id FROM scope UNION ALL "
                "SELECT session_id,parent_id FROM task_agent_sessions WHERE parent_id IN scope) "
                "SELECT parent FROM related r WHERE EXISTS (SELECT 1 FROM agent_approvals "
                "WHERE state='pending' AND session_id=r.id) OR EXISTS (SELECT 1 "
                "FROM pending_chat_questions WHERE session_id=r.id) LIMIT 1",
                ids,
            )
            self.attention = str(approvals[0]) if approvals else ""
            async with state.store.db.execute(
                "SELECT key FROM continuation_items WHERE status!='watching' "
                "AND key IN (SELECT value FROM json_each(?))",
                (json.dumps(sorted(self.keys)),),
            ) as cursor:
                verified = {row[0] for row in await cursor.fetchall()}
            pending = self.batch_keys - verified
            retry = pending and await state.store._one(
                "SELECT 1 FROM continuation_batches b JOIN continuation_items i "
                "ON json_extract(i.data,'$.batch_id')=b.id AND i.source='batch' "
                "JOIN continuation_policies c ON c.project_id=b.project_id "
                "WHERE i.key IN (SELECT value FROM json_each(?)) "
                "AND c.enabled AND c.paused_until<=? AND b.status IN ('watching','collecting') "
                "AND b.next_retry BETWEEN ? AND ? LIMIT 1",
                (
                    json.dumps(sorted(pending)), time.time(), time.time() - 10,
                    time.time() + RETRY_WINDOW,
                ),
            )
            busy = await state.store._one(
                "WITH scope AS (SELECT value AS id FROM json_each(?)) "
                "SELECT 1 FROM sessions WHERE active_run_id IS NOT NULL AND id IN scope "
                "UNION ALL SELECT 1 FROM chat_requests WHERE status='running' "
                "AND session_id IN scope AND id IN (SELECT request_id FROM project_dispatches) "
                "UNION ALL SELECT 1 FROM agent_events WHERE status='running' "
                "AND session_id IN scope "
                "UNION ALL SELECT 1 FROM agent_events WHERE session_id IN scope "
                "AND status IN ('pending','retry_wait') AND available_at<=? "
                "AND max(available_at,created_at)>=? "
                "UNION ALL SELECT 1 FROM project_reports WHERE delivered=0 AND session_id IN scope "
                "LIMIT 1",
                (*ids, time.time() + RETRY_WINDOW, time.time() - 30),
            )
        # Long multi-job transfers can outlive one launch timeout. Renew only an active
        # request and never mistake the lease for a receipt.
        collecting = getattr(getattr(state.continuation, "batches", None), "busy", False)
        in_progress = pending and (collecting or retry or busy or approvals or backlog)
        if not self.accepted and in_progress and now - self.last_heartbeat >= 15:
            try:
                await asyncio.to_thread(
                    write_object, self.folder, "wake-busy.json",
                    {"version": 1, "nonce": self.nonce, "updated": time.time()},
                )
                self.last_heartbeat = now
            except OSError:
                logger.warning("Unable to renew the batch launch")
        # Don't acknowledge a launch that failed before it could verify the original job.
        if (
            not self.accepted
            and verified
            and not in_progress
            and state.continuation.checked
            and (verified == self.keys or now - self.started >= VERIFY_SECONDS)
        ):
            try:
                await asyncio.to_thread(
                    write_object,
                    self.folder,
                    "wake-ack.json",
                    {
                        "version": 1,
                        "nonce": self.nonce,
                        "received": time.time(),
                        "keys": sorted(verified),
                    },
                )
                self.accepted = True
            except OSError:
                logger.warning("Unable to write the monitor acknowledgement")
        if not self.background:
            return "foreground"
        if approvals or backlog:
            self.last_busy = now
            return "approval"
        if (
            busy
            or state.chat_queue.tasks
            or state.agent_backends.context.tasks
            or state.project_service.reviews
            or plans.dispatcher.tasks
            or plans.summarizing
            or plans.repair_tasks
            or any(lock.locked() for lock in plans.locks.values())
            or state.continuation.lock.locked()
            or state.continuation.processing.locked()
            or state.continuation.results.busy
            or collecting
            or retry
        ):
            self.last_busy = now
            return "busy"
        if now - self.last_busy < QUIET_SECONDS or (
            not self.accepted and now - self.started < VERIFY_SECONDS
        ):
            return "busy"
        return "idle"
