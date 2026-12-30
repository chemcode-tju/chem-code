"""Wait for all confirmed allocations before doing any model work, including after quit."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import defaultdict
from contextvars import Context
from typing import TYPE_CHECKING

from chemistry_agent.analysis import batch_summary, result_fetch, result_materials
from chemistry_agent.analysis.result_fetch import FetchResult
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import batch_delivery, batch_index
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.monitoring.continuation_snapshot import AssistantSnapshot, matches, rows
from chemistry_agent.projects.continuation import _waiting

if TYPE_CHECKING:
    from chemistry_agent.monitoring.continuation import Continuation

logger = logging.getLogger(__name__)


class Superseded(Exception):
    """A local policy, cancellation or reply won while an SSH call was in progress."""


class Deferred(Exception):
    """A scheduler hint could not yet be independently verified."""


def partition(items: list[dict]) -> dict[str, list[dict]]:
    grouped = defaultdict(list)
    for item in items:
        if item["source"] == "batch":
            grouped[item["batch_id"]].append(item)
    return grouped


class BatchQueue:
    """One worker per desktop. Database generations make repeated scans and launches idempotent."""

    def __init__(self, monitor: Continuation) -> None:
        self.monitor = monitor
        self.state = monitor.state
        self.store = monitor.store
        self.task: asyncio.Task | None = None
        self.project = ""

    @property
    def busy(self) -> bool:
        return bool(self.task and not self.task.done())

    def invalidate(self, project: str) -> None:
        if self.task and self.project == project:
            self.task.cancel()

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None

    async def tick(self, policies: dict, items: list[dict], assistant: AssistantSnapshot) -> None:
        by_group = partition(items)
        if not by_group:
            return
        async with self.store.lock:
            groups = await batch_index.active(self.store)
        wake = getattr(self.state, "desktop_wake", None)
        for key, group in groups.items():
            members = sorted(by_group.get(key, []), key=lambda m: m["job_id"])
            policy = policies.get(group["project_id"])
            if (
                not policy
                or not batch_index.cohort(group, members)
                or policy["lead_id"] != group["session_id"]
                or (wake and wake.background and group["project_id"] not in wake.projects)
            ):
                continue
            if group["request_id"]:
                await batch_delivery.reconcile(self.store, group, members)
                continue
            if (
                not policy["enabled"]
                or policy["paused_until"] > time.time()
                or group["next_retry"] > time.time()
                or (wake and wake.background and any(m["key"] not in wake.keys for m in members))
            ):
                continue
            if not await self.progress(group, members, assistant) or self.busy:
                continue
            if group["report_after"] > time.time() or policy["approval"] or policy["busy"]:
                continue
            self.project = group["project_id"]
            self.task = asyncio.create_task(
                self.run(group, policy, members), name=f"batch:{key}", context=Context()
            )

    async def progress(
        self, group: dict, members: list[dict], assistant: AssistantSnapshot
    ) -> bool:
        """Queue disappearance alone is not completion. Even a complete hint needs SSH recheck."""
        record = assistant.records.get(group["host"])
        if not record:
            return False
        changed = []
        live = {row["id"]: row for row in rows(record.get("jobs"))}
        for member in members:
            if member["alias"] != record["alias"] or member["user"] != record["account"]:
                return False
            allocation = live.get(member["job_id"])
            if not allocation or not matches(member, record, allocation):
                allocation = assistant.confirmation(member)
            if not allocation:
                continue
            code = allocation.get("exitCode", "") if allocation["state"] in TERMINAL_STATES else ""
            if (member["state"], member.get("exit_code")) != (allocation["state"], code):
                member.update(state=allocation["state"], exit_code=code)
                changed.append(member)
        done = sum(row["state"] in TERMINAL_STATES for row in members)
        if changed:
            async with self.store.transaction():
                for member in changed:
                    await self.store.db.execute(
                        "UPDATE continuation_items SET state=?,data=json_set(data,'$.exit_code',?),"
                        "updated=? WHERE key=? AND status='watching'",
                        (member["state"], member.get("exit_code"), time.time(), member["key"]),
                    )
                await self.store.db.execute(
                    "UPDATE continuation_batches SET detail=?,updated_at=? "
                    "WHERE id=? AND status='watching' AND attempt=?",
                    (
                        f"已结束 {done}/{len(members)} 个作业",
                        time.time(),
                        group["id"],
                        group["attempt"],
                    ),
                )
        return done == len(members)

    async def current(self, group: dict, policy: dict) -> None:
        """Caller owns the store transaction. Never dispatch under a stale grant."""
        current = (await ledger.projects(self.store)).get(group["project_id"])
        settings = self.state.settings
        if (
            settings.auth_enabled
            or not settings.automation_enabled
            or not settings.platform_agent_enabled
            or not current
            or not current["enabled"]
            or current["paused_until"] > time.time()
            or current["lead_id"] != group["session_id"]
            or current["revision"] != policy["revision"]
            or not await self.store._one(
                "SELECT 1 FROM continuation_batches WHERE id=? AND attempt=? "
                "AND request_id IS NULL "
                "AND status IN ('watching','collecting') AND report_after<=?",
                (group["id"], group["attempt"], time.time()),
            )
        ):
            raise Superseded
        if await _waiting(self.store, group["session_id"]):
            raise Superseded

    async def verify(self, group: dict, members: list[dict]) -> list[dict]:
        plan = batch_index.Plan(
            host=group["host"],
            job_ids=[m["job_id"] for m in members],
            submitted={m["job_id"]: m["submitted"] for m in members},
        )
        observed = await batch_index.verify(self.monitor, await self.monitor.snapshot(), plan)
        if any(
            row["identity"] != pinned["identity"]
            or row["alias"] != pinned["alias"]
            or row["state"] not in TERMINAL_STATES
            or row["status"] != "observed"
            for row, pinned in zip(observed, members, strict=True)
        ):
            raise Deferred
        for row, member in zip(observed, members, strict=True):
            if member.get("scheduler_logs") and not row.get("scheduler_logs"):
                row["scheduler_logs"] = member["scheduler_logs"]
            member.update(state=row["state"], success=row["success"], exit_code=row["exit_code"])
        return observed

    async def fetch(self, observed: list[dict], policy: dict, failures: int) -> list[FetchResult]:
        rules = policy["collection"]
        if not rules["enabled"]:
            return [FetchResult() for _ in observed]
        results = []
        size = count = 0
        for start in range(0, len(observed), 2):
            if size >= batch_summary.MAX_BYTES or count >= batch_summary.MAX_FILES:
                break
            pair = await asyncio.gather(
                *(
                    result_fetch.fetch_results(self.state, item, patterns=tuple(rules["patterns"]))
                    for item in observed[start : start + 2]
                )
            )
            for result in pair:
                if result.retryable and failures < 2:
                    raise Deferred
                length = sum(len(file.data) for file in result.files)
                if (
                    size + length > batch_summary.MAX_BYTES
                    or count + len(result.files) > batch_summary.MAX_FILES
                ):
                    result = FetchResult(reason="整批文件超过自动取回上限。")
                else:
                    size += length
                    count += len(result.files)
                results.append(result)
        results.extend(
            FetchResult(reason="整批文件超过自动取回上限。")
            for _ in range(len(results), len(observed))
        )
        return results

    async def run(self, group: dict, policy: dict, members: list[dict]) -> None:
        try:
            async with self.store.transaction():
                await self.current(group, policy)
                await self.store.db.execute(
                    "UPDATE continuation_batches SET status='collecting',detail=?,updated_at=? "
                    "WHERE id=?",
                    ("整批核对并整理结果", time.time(), group["id"]),
                )
            observed = await self.verify(group, members)
            if group["evidence"]:
                # An explicit retry after a failed lead turn reuses the original immutable inputs.
                previous = json.loads(group["evidence"])
                if previous["collection_enabled"] and not policy["collection"]["enabled"]:
                    raise AgentError("batch_policy", "请先恢复原取回设置再重试解读。", 409)
                await self.commit(group, members, policy, None)
            else:
                results = await self.fetch(observed, policy, group["failures"])
                bundle, summary = await asyncio.to_thread(
                    batch_summary.combine,
                    group,
                    members,
                    results,
                    enabled=policy["collection"]["enabled"],
                )
                item = batch_summary.material(group, members)
                async with result_materials.staged(
                    self.store, item, bundle, batch=summary
                ) as publication:
                    await self.commit(group, members, policy, publication)
            self.state.project_service.wake.set()
        except Superseded:
            pass
        except (Deferred, AgentError, OSError, TimeoutError) as exc:
            terminal = isinstance(exc, AgentError) and exc.code not in (
                "batch_identity",
                "batch_host",
            )
            await self.error(group, members, exc.message if terminal else "", terminal)
        except Exception:
            logger.exception("Could not complete the batch")
            await self.error(group, members, "批次整理未完成，请核对后重试。", True)
        finally:
            self.monitor.changed.set()

    async def commit(
        self,
        group: dict,
        members: list[dict],
        policy: dict,
        publication: result_materials.Publication | None,
    ) -> None:
        async with self.store.transaction():
            await self.current(group, policy)
            for member in members:
                cursor = await self.store.db.execute(
                    "UPDATE continuation_items SET state=?,success=?,"
                    "data=json_set(data,'$.exit_code',?) WHERE key=? AND status='watching' "
                    "AND source='batch' AND request_id IS NULL",
                    (member["state"], member["success"], member["exit_code"], member["key"]),
                )
                if cursor.rowcount != 1:
                    raise Superseded
            await batch_delivery.dispatch(self.state, group, members, policy, publication)

    async def error(self, group: dict, members: list[dict], detail: str, terminal: bool) -> None:
        failures = group["failures"] + 1
        async with self.store.transaction():
            if not await self.store._one(
                "SELECT 1 FROM continuation_batches WHERE id=? AND attempt=? "
                "AND status='collecting' AND request_id IS NULL",
                (group["id"], group["attempt"]),
            ):
                return
            if terminal or failures >= 4:
                await batch_delivery.update(
                    self.store,
                    group,
                    members,
                    "failed",
                    detail or "无法核对全部作业，本次未唤醒主对话。",
                    progress_id=group["progress_id"],
                )
            else:
                delay = (15, 60, 180)[failures - 1]
                await self.store.db.execute(
                    "UPDATE continuation_batches SET status='watching',detail=?,failures=?,"
                    "next_retry=?,updated_at=? WHERE id=?",
                    (
                        "正在等待作业身份或结果文件再次核实",
                        failures,
                        time.time() + delay,
                        time.time(),
                        group["id"],
                    ),
                )
