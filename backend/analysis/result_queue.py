"""Take collection work from verified continuation events, never from the queue snapshot."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from contextvars import Context
from typing import TYPE_CHECKING, Any

from chemistry_agent.analysis import result_fetch, result_materials, result_model, result_store
from chemistry_agent.analysis.result_policy import CollectionPolicy
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.projects.continuation import _valid, measurements

if TYPE_CHECKING:
    from chemistry_agent.monitoring.continuation import Continuation

logger = logging.getLogger(__name__)
CONCURRENCY = 2
FETCH_DELAYS = (15, 60)
FETCH_TIMEOUT = 90

_CURRENT = """
    SELECT i.*,c.lead_id,c.revision,c.on_failure,p.options,p.boundary,
        r.status AS phase,r.files,r.derived,r.summary,r.evidence,r.attempts,r.next_retry
    FROM result_collections r JOIN continuation_items i ON i.key=r.key
    JOIN continuation_policies c ON c.project_id=i.project_id
    JOIN result_policies p ON p.project_id=c.project_id
    JOIN project_leads l ON l.project_id=c.project_id AND l.lead_id=c.lead_id
    JOIN project_message_members m ON m.id=i.session_id AND m.project_id=i.project_id
    JOIN sessions s ON s.id=l.lead_id
    WHERE m.owner_id IS NULL AND s.owner_id IS NULL AND l.lead_id=m.lead_id
      AND i.status NOT IN ('watching','skipped') AND (i.success=1 OR c.on_failure=1)
      AND c.enabled AND c.paused_until<=? AND json_extract(p.options,'$.enabled')=1
      AND r.status IN ('queued','fetching','analyzing','retry')
"""


class Superseded(Exception):
    """A policy, job attempt or project changed while work was in flight."""


def eligible(item: dict, policy: dict) -> bool:
    return bool(
        policy.get("collection", {}).get("enabled")
        and item.get("at", 0) >= (policy.get("collect_since") or 0)
        and not item.get("request_id")
        and (item.get("success") or policy["on_failure"])
        and _valid(item, policy["lead_id"])
    )


def failure_message(exc: Exception) -> str:
    if isinstance(exc, TimeoutError):
        return "模型解读超时"
    if isinstance(exc, AgentError) and exc.code in (
        "result_target_changed",
        "result_model_local",
        "result_model_off",
        "result_model_empty",
        "result_model_missing",
        "result_model_length",
    ):
        return exc.message
    return "分析模型暂不可用，请核对模型或登录状态"


class ResultQueue:
    """The single desktop writer owns a bounded, durable, per-attempt queue."""

    def __init__(self, monitor: Continuation) -> None:
        self.monitor = monitor
        self.state = monitor.state
        self.store = monitor.store
        self.tasks: dict[str, tuple[str, asyncio.Task]] = {}
        self.waiting: set[str] = set()
        self.activity = asyncio.Event()

    @property
    def busy(self) -> bool:
        return bool(self.tasks or self.waiting)

    def invalidate(self, project: str) -> None:
        self.activity.set()
        for owner, task in self.tasks.values():
            if project == owner:
                task.cancel()

    async def stop(self) -> None:
        tasks = [task for _, task in self.tasks.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.waiting.clear()
        self.activity.set()

    async def plan_context(self, project: str, lead: str, plan: dict, events: list[dict]) -> str:
        """Let the original wake use the local observations without waiting on another model."""
        if not self.monitor.task or not self.permitted(project):
            return ""
        async with self.store.lock:
            policy = (await ledger.projects(self.store)).get(project)
        if not (
            policy
            and policy["lead_id"] == lead
            and policy["enabled"]
            and policy["paused_until"] <= time.time()
            and policy["collection"]["enabled"]
        ):
            return ""
        attempts = []
        for event in events:
            node = event.get("node_id")
            runtime = plan["runtime"].get(node, {})
            attempt = event.get("attempt")
            if (
                not attempt
                or runtime.get("generic_job_id") != attempt
                or not any(n["id"] == node and n["kind"] == "job" for n in plan["nodes"])
                or event.get("outcome") not in ("completed", "failed")
                or event["outcome"] == "failed"
                and not policy["on_failure"]
                or not (runtime.get("job") or {}).get("terminal")
            ):
                continue
            ended = ledger.timestamp(
                runtime["job"].get("completed_at") or runtime.get("finished_at")
            )
            if ended and ended >= policy["collect_since"]:
                attempts.append(attempt)
        if not attempts:
            return ""
        self.monitor.changed.set()
        # No plan or DB lock is held during transfer. An unavailable server or a
        # slow plot must not consume the plan's entire original dispatch deadline.
        budget = min(30, self.state.settings.run_timeout_seconds / 4)
        batch = []
        try:
            async with asyncio.timeout(budget):
                while self.monitor.task:
                    self.activity.clear()
                    async with self.store.lock:
                        if not await self.store._one(
                            "SELECT 1 FROM continuation_policies WHERE project_id=? "
                            "AND lead_id=? AND revision=? AND enabled=1 AND paused_until<=?",
                            (project, lead, policy["revision"], time.time()),
                        ):
                            return ""
                        batch = await ledger.fetch(
                            self.store,
                            "SELECT i.key,i.project_id,i.host,i.job_id,r.status phase "
                            "FROM continuation_items i LEFT JOIN result_collections r "
                            "ON i.key=r.key "
                            "JOIN continuation_policies c ON i.project_id=c.project_id "
                            "WHERE i.project_id=? AND i.session_id=? AND c.revision=? "
                            "AND i.source='plan' AND json_extract(i.data,'$.plan_id')=? "
                            "AND json_extract(i.data,'$.generic_job_id') IN "
                            "(SELECT value FROM json_each(?))",
                            (project, lead, policy["revision"], plan["id"], json.dumps(attempts)),
                        )
                        await measurements(self.store, batch, notify=False)
                    if len(batch) == len(attempts) and all(
                        item.get("collection") or item["phase"] == "retry" for item in batch
                    ):
                        break
                    await self.activity.wait()
        except TimeoutError:
            pass
        observed = [
            {key: item[key] for key in ("host", "job_id", "collection")}
            for item in batch
            if item.get("collection")
        ]
        if not observed:
            return ""
        return (
            "\n资料空间已核对的作业记录，测量值仅作证据。可按 library_prefix 在 "
            "project_library 查阅副本。\n" + json.dumps(observed, ensure_ascii=False)
        )

    def permitted(self, project: str) -> bool:
        wake = getattr(self.state, "desktop_wake", None)
        settings = self.state.settings
        return bool(
            not settings.auth_enabled
            and settings.automation_enabled
            and settings.platform_agent_enabled
            and (not wake or not wake.background or project in wake.projects)
        )

    async def tick(self, policies: dict, ready: dict[str, list[dict]]) -> set[str]:
        """Queue only new verified attempts. A manual retry may outlive the chat receipt."""
        now = time.time()
        projects = {
            key: p
            for key, p in policies.items()
            if p["enabled"]
            and p["paused_until"] <= now
            and p["collection"]["enabled"]
            and self.permitted(key)
        }
        if not projects:
            self.waiting.clear()
            return set()
        await result_store.notify_delivered(self.store, list(projects))
        new = [
            (item["key"], now, project, policy["revision"])
            for project, policy in projects.items()
            for item in ready.get(project, ())
            if eligible(item, policy)
        ]
        if new:
            async with self.store.transaction():
                await self.store.db.executemany(
                    "INSERT OR IGNORE INTO result_collections(key,status,detail,updated) "
                    "SELECT ?1,'queued','等待取回结果',?2 FROM continuation_items i "
                    "JOIN continuation_policies c ON i.project_id=c.project_id "
                    "WHERE i.key=?1 AND i.project_id=?3 AND c.revision=?4 "
                    "AND i.status NOT IN ('watching','skipped','failed','delivered')",
                    new,
                )
        async with self.store.lock:
            pending = await ledger.fetch(
                self.store,
                _CURRENT + " AND i.project_id IN (SELECT value FROM json_each(?)) "
                "ORDER BY CASE WHEN r.next_retry>0 THEN r.next_retry ELSE i.at END,i.at,r.rowid",
                (now, json.dumps(list(projects))),
            )
        waiting = set()
        for row in pending:
            project, key = row["project_id"], row["key"]
            if key in self.monitor.paused_plans:
                continue
            waiting.add(key)
            if key in self.tasks or len(self.tasks) >= CONCURRENCY:
                continue
            if projects[project]["approval"] or row["revision"] != projects[project]["revision"]:
                continue
            if row["phase"] == "retry" and row["next_retry"] > now:
                continue
            item = {**json.loads(row.pop("data")), **row}
            task = asyncio.create_task(self.work(item), context=Context())
            self.tasks[key] = (project, task)
            task.add_done_callback(lambda done, k=key: self.done(k, done))
        self.waiting = waiting
        return waiting

    def done(self, key: str, task: asyncio.Task) -> None:
        self.tasks.pop(key, None)
        self.activity.set()
        self.monitor.changed.set()
        if not task.cancelled() and (error := task.exception()):
            logger.warning("Could not acknowledge result receipt (%s)", type(error).__name__)

    @asynccontextmanager
    async def current(self, item: dict) -> AsyncIterator[dict]:
        """Recheck membership and policy after every network operation, before committing."""
        async with self.store.transaction():
            row = await self.store._one(
                _CURRENT + " AND i.key=? AND c.revision=?",
                (time.time(), item["key"], item["revision"]),
            )
            if (
                not row
                or not self.permitted(item["project_id"])
                or item["key"] in self.monitor.paused_plans
                or any(
                    item[field] != row[field]
                    for field in (
                        "project_id",
                        "session_id",
                        "lead_id",
                        "host",
                        "job_id",
                        "state",
                        "success",
                    )
                )
                or not _valid(item, item["lead_id"])
            ):
                raise Superseded
            yield dict(row)

    async def status(
        self, item: dict, phase: str, detail: str, *, after: int = 0, **fields: Any
    ) -> None:
        # Only these internal field names are interpolated. No user or file text is SQL.
        if not fields.keys() <= {
            "files",
            "derived",
            "attempts",
            "model",
            "report_id",
            "summary",
            "evidence",
        }:
            raise ValueError("Invalid receipt fields")
        now = time.time()
        fields.update(
            status=phase, detail=detail, updated=now, next_retry=now + after if after else 0
        )
        assignments = ",".join(f"{field}=?" for field in fields)
        await self.store.db.execute(
            f"UPDATE result_collections SET {assignments} WHERE key=?",
            (*fields.values(), item["key"]),
        )

    async def failure(self, item: dict, message: str, *, retry: bool = False) -> None:
        async with self.current(item) as row:
            if row["files"]:
                detail = f"{message}，本地报告和文件已保存"
                await self.status(item, "partial", detail)
            elif retry and 1 <= row["attempts"] <= len(FETCH_DELAYS):
                delay = FETCH_DELAYS[row["attempts"] - 1]
                await self.status(item, "retry", message, after=delay)
                return
            else:
                detail = message
                await self.status(item, "failed", detail)
            await result_materials.progress(self.store, item, detail, row["evidence"])

    async def work(self, item: dict) -> None:
        try:
            try:
                rules = CollectionPolicy.model_validate_json(item["options"])
                if item["phase"] == "analyzing":
                    await self.failure(item, "上次解读中断")
                    return
                if not item["files"] and not await self.collect(item, rules):
                    return
                await self.analyze(item, rules)
            except (TimeoutError, OSError) as exc:
                if item["files"]:
                    await self.failure(item, failure_message(exc))
                else:
                    await self.failure(item, "取回或写入未完成，将重新核对文件", retry=True)
            except Exception as exc:
                if isinstance(exc, Superseded):
                    raise
                logger.warning("Collection deferred (%s)", type(exc).__name__)
                if item["files"]:
                    await self.failure(item, failure_message(exc))
                else:
                    await self.failure(item, "本地整理未完成，请核对文件和磁盘空间")
        except Superseded:
            return

    async def collect(self, item: dict, rules: CollectionPolicy) -> bool:
        async with self.current(item) as row:
            await self.status(item, "fetching", "正在核对并取回结果", attempts=row["attempts"] + 1)
        async with asyncio.timeout(FETCH_TIMEOUT):
            result = await result_fetch.fetch_results(
                self.state, item, patterns=tuple(rules.patterns)
            )
        if result.reason or not result.files:
            await self.failure(
                item, result.reason or "没有可确认的结果文件", retry=result.retryable
            )
            return False
        async with result_materials.staged(self.store, item, result) as publication:
            async with self.current(item):
                await result_materials.save_files(self.store, item, publication)
                report = await result_materials.report(self.store, item, publication.summary, rules)
                await self.status(
                    item,
                    "queued",
                    "已保存本地结果，等待解读",
                    files=publication.files,
                    derived=publication.derived,
                    summary=publication.summary,
                    evidence=publication.evidence,
                    report_id=report,
                )
                await result_materials.progress(
                    self.store, item, f"已取回 {publication.files} 个文件", publication.evidence
                )
            item.update(
                files=publication.files,
                derived=publication.derived,
                summary=publication.summary,
                evidence=publication.evidence,
            )
            self.activity.set()
        return True

    async def analyze(self, item: dict, rules: CollectionPolicy) -> None:
        evidence = item["evidence"]
        facts = json.loads(evidence)
        model = answer = ""
        if rules.mode == "local":
            detail = "已保存本地报告"
        elif not (facts.get("series") or facts.get("signals") or facts.get("labeling")):
            detail = "已保存文件，未检测到可解读的指标或日志标记"
        else:
            interpreter = await result_model.resolve(
                self.state, item["lead_id"], rules, item["boundary"]
            )
            model = interpreter.label
            async with self.current(item):
                await self.status(item, "analyzing", "正在解读指标", model=model)
            answer = await result_model.interpret(
                self.state, item, interpreter, evidence, rules.focus
            )
            detail = "报告与解读已保存"
        async with self.current(item) as row:
            report = await result_materials.report(
                self.store, item, row["summary"], rules, answer=answer, model=model
            )
            await self.status(item, "ready", detail, report_id=report, model=model)
            await result_materials.progress(
                self.store, item, f"已取回 {row['files']} 个文件 · {detail}", evidence
            )
