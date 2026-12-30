"""Join a private Slurm observer to the normal plan executor and project inbox."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections import defaultdict
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from chemistry_agent.analysis.result_queue import ResultQueue, eligible
from chemistry_agent.compute.execution.plan_index import read_plans
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import batch_index, batch_queue
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.monitoring.continuation_snapshot import (
    HOST,
    JOB,
    STAMP,
    AssistantSnapshot,
    clean,
    matches,
    rows,
    write_object,
)
from chemistry_agent.projects.continuation import reconcile

logger = logging.getLogger(__name__)
POLL = 5


def plan_entry(plan: dict, node: dict, project: str, assistant: AssistantSnapshot) -> dict | None:
    runtime = plan["runtime"][node["id"]]
    job = runtime["job"]
    generic = runtime["generic_job_id"]
    host = clean(job.get("host"))
    number = str(job.get("scheduler_job_id") or "")
    if not generic or not HOST.fullmatch(host) or not JOB.fullmatch(number):
        return None
    identity = job.get("identity") or {}
    submitted = clean(identity.get("submitted_at")) if job.get("origin") == "adopted" else ""
    name = "" if job.get("origin") == "adopted" else clean(job.get("name"))
    if name and name != f"chem-{generic}":
        name = ""
    stable = f"plan:{project}:{plan['session_id']}:{plan['id']}:{node['id']}:{generic}"
    return {
        "key": str(uuid5(NAMESPACE_URL, stable)),
        "project_id": project,
        "source": "plan",
        "session_id": plan["session_id"],
        "session_title": plan["session_title"],
        "plan_id": plan["id"],
        "node_id": node["id"],
        "generic_job_id": generic,
        "title": node["title"],
        "host": host,
        "job_id": number,
        "state": clean(job.get("scheduler_state")).upper() or "UNKNOWN",
        "alias": assistant.aliases.get(host, ""),
        "identity": {},
        "submitted": submitted,
        "name": name,
        "user": clean(identity.get("user") or job.get("user")),
    }


def bindings(item: dict) -> set[tuple[str, ...]]:
    """A follow can precede the scan that discovers the project's own submission."""
    if not item["user"] or not item["alias"]:
        return set()
    prefix = tuple(item[key] for key in ("project_id", "host", "alias", "user", "job_id"))
    result = set()
    if item["submitted"]:
        result.add((*prefix, "submitted", item["submitted"]))
    label = item["title"] if item["source"] == "follow" else item["name"]
    if label.startswith("chem-"):
        result.add((*prefix, "name", label))
    return result


def pinned(item: dict, assistant: AssistantSnapshot) -> bool:
    if not item["alias"] or assistant.aliases.get(item["host"]) != item["alias"]:
        return False
    if item["submitted"]:
        return bool(item["user"] and STAMP.fullmatch(item["submitted"]))
    try:
        return item["name"] == f"chem-{UUID(item['generic_job_id'])}"
    except (ValueError, AttributeError):
        return False


def watch_description(
    item: dict, policy: dict, assistant: AssistantSnapshot, desktop: bool
) -> tuple[str, str]:
    if not policy["enabled"] or policy["paused_until"] > time.time():
        return "paused", "已暂缓自动接续"
    if item["status"] == "blocked":
        return "blocked", item["detail"]
    if item["status"] != "watching":
        return "checking", item["detail"]
    if item["detail"]:
        return "blocked", item["detail"]
    if not desktop:
        return "watching", "仅在工作台运行时检查"
    if not pinned(item, assistant):
        return "unavailable", "请核对服务器别名和作业身份"
    if not assistant.running:
        return "unavailable", "监控助手未运行"
    if assistant.paused:
        return "paused", "监控助手已暂停"
    if item["host"] not in assistant.selected:
        return "unavailable", "请在监控助手中勾选此服务器"
    if item["host"] not in assistant.records:
        return "unavailable", "等待服务器恢复连接"
    if not assistant.wake_enabled:
        return "watching", "退出后自动唤醒已关闭"
    if not assistant.records[item["host"]].get("accounting"):
        return "watching", "记账暂不可用，结束状态待核对"
    return "watching", "等待 Slurm 终态"


class Continuation:
    """One coordinator per existing desktop writer. Explicit follow jobs are observation-only."""

    def __init__(self, state: Any) -> None:
        self.state = state
        self.plans = state.calculation_chat.plans
        self.store = state.store
        self.platform = state.settings.platform_path
        self.folder: Path | None = getattr(state.settings, "monitor_folder", None)
        self.lock = asyncio.Lock()
        self.processing = asyncio.Lock()
        self.changed = asyncio.Event()
        self.task: asyncio.Task | None = None
        self.checked = 0.0
        self.paused_plans: set[str] = set()
        self.hints: dict[str, float] = {}
        self.settled: set[str] = set()
        self.previous: list[dict] | None = None
        self.error = ""
        self.results = ResultQueue(self)
        self.batches = batch_queue.BatchQueue(self)
        self.plans.result_queue = self.results

    async def snapshot(self) -> AssistantSnapshot:
        return await asyncio.to_thread(AssistantSnapshot, self.folder, self.platform)

    async def context(self) -> tuple[dict, dict, list[dict]]:
        async with self.store.lock:
            projects = await ledger.projects(self.store)
            members = {
                row["session_id"]: row
                for row in await ledger.fetch(self.store, ledger.MEMBERS)
                if row["project_id"] in projects and projects[row["project_id"]]["enabled"]
            }
            items = await ledger.items(self.store)
        return projects, members, items

    async def index(self, assistant: AssistantSnapshot) -> tuple[dict, list[dict]]:
        policies, members, items = await self.context()
        wake = getattr(self.state, "desktop_wake", None)
        if wake and wake.background:
            # Newly delegated threads retain the permissions of their existing project.
            wake.sessions.update(
                key for key, row in members.items() if row["project_id"] in wake.projects
            )
        if not members and not items:
            self.paused_plans.clear()
            return policies, []
        active = {row["key"]: row for row in items}
        titles = {key: row["title"] for key, row in members.items()}
        plans, unreadable = (
            await asyncio.to_thread(read_plans, self.state.calculation_chat.root, titles)
            if titles
            else ([], 0)
        )
        paused = set()
        seen = set()
        plan_bindings = set()
        candidates = []
        for plan in plans:
            project = members[plan["session_id"]]["project_id"]
            for node in plan["nodes"]:
                if node["kind"] != "job":
                    continue
                runtime = plan["runtime"][node["id"]]
                entry = plan_entry(plan, node, project, assistant)
                if not entry:
                    continue
                key = entry["key"]
                seen.add(key)
                if key in self.settled and key not in active:
                    continue
                if plan["status"] in {"stopped", "stopping", "draft"}:
                    if key in active and not active[key]["request_id"]:
                        candidates.append((active[key], "skipped", "方案已停止", None))
                    continue
                terminal = runtime["status"] in {"completed", "failed"}
                if terminal and not (
                    runtime["job"].get("terminal") and entry["state"] in TERMINAL_STATES
                ):
                    if key in active and not active[key]["request_id"]:
                        candidates.append(
                            (active[key], "skipped", "步骤已停止跟踪，未确认作业结束", None)
                        )
                    continue
                if terminal and key not in active:
                    ended = ledger.timestamp(
                        runtime["job"].get("completed_at") or runtime["finished_at"]
                    )
                    if ended < policies[project]["since"]:
                        continue
                if not terminal and runtime["status"] != "running":
                    continue
                plan_bindings.update(bindings(entry))
                if plan["status"] == "paused":
                    paused.add(key)
                if terminal:
                    success = bool(
                        runtime["status"] == "completed" and runtime["job"].get("finished_ok")
                    )
                    candidates.append((entry, "observed", "方案已核对作业结果", success))
                else:
                    candidates.append((entry, "watching", "", None))
        self.paused_plans = paused
        registered = set()
        async with self.store.transaction():
            current = await ledger.projects(self.store)
            for entry, status, detail, success in candidates:
                project = entry["project_id"]
                if (
                    project not in current
                    or current[project]["revision"] != policies[project]["revision"]
                ):
                    continue
                existing = active.get(entry["key"])
                if not existing:
                    await ledger.register(self.store, entry)
                    existing = {**entry, "detail": "", "status": "watching"}
                registered.add(entry["key"])
                if (
                    existing["status"] == "watching"
                    or not existing.get("request_id")
                    and status in ("watching", "skipped")
                ):
                    await ledger.transition(
                        self.store, existing, status, detail, state=entry["state"], success=success
                    )
            for item in items:
                if (
                    item["source"] == "follow"
                    and not item["request_id"]
                    and not plan_bindings.isdisjoint(bindings(item))
                ):
                    await ledger.transition(self.store, item, "skipped", "已由同一项目的方案跟踪")
                    continue
                if item["source"] != "plan" or item["key"] in seen or item["request_id"]:
                    continue
                policy = current.get(item["project_id"])
                if (
                    policy
                    and policy["enabled"]
                    and not unreadable
                    and item["session_id"] in members
                ):
                    await ledger.transition(self.store, item, "skipped", "原方案或作业尝试已更换")
            items = await ledger.items(self.store)
        # Cache only actual attempts that reached a final state. Historical,
        # paused, draft or incomplete plans may become eligible in a later scan.
        self.settled = ((self.settled & seen) | registered) - {item["key"] for item in items}
        return current, items

    async def publish(
        self, projects: dict, items: list[dict], assistant: AssistantSnapshot
    ) -> None:
        if not self.folder:
            return
        entries = []
        batched = batch_queue.partition(items)
        groups = {}
        if batched and getattr(assistant, "batch_protocol", False):
            async with self.store.lock:
                groups = await batch_index.active(self.store)
        for item in items:
            policy = projects.get(item["project_id"])
            batch = {}
            if item["source"] == "batch":
                group = groups.get(item["batch_id"])
                if (
                    not group or group["request_id"] or not policy
                    or group["session_id"] != policy["lead_id"]
                    or not batch_index.cohort(group, batched[group["id"]])
                ):
                    continue
                batch = {
                    "batch_id": group["id"], "batch_size": group["total"],
                    "batch_attempt": group["attempt"],
                    "report_after": group["report_after"],
                }
            if (
                not policy
                or not policy["enabled"]
                or not (
                    item["status"] == "watching"
                    or item["status"] == "observed" and eligible(item, policy)
                )
                or item["key"] in self.paused_plans
                or not pinned(item, assistant)
            ):
                continue
            fields = ("key", "host", "alias", "job_id", "user", "submitted", "name", "source")
            entries.append(
                {
                    **{key: item[key] for key in fields},
                    **batch,
                    "project": policy["name"],
                    "resume_at": int(policy["paused_until"]),
                    # An explicit plan wait must still run. The policy only controls
                    # the additional main-chat turn after that original wait.
                    "on_failure": item["source"] in ("plan", "batch") or policy["on_failure"],
                }
            )
        entries.sort(key=lambda entry: entry["key"])
        if self.previous == entries and (self.folder / "manifest.json").is_file():
            return
        if entries or self.folder.is_dir():
            await asyncio.to_thread(
                write_object,
                self.folder,
                "manifest.json",
                {"version": 1, "updated": time.time(), "entries": entries},
            )
        self.previous = entries

    async def inspect_follow(self, item: dict, assistant: AssistantSnapshot) -> None:
        """Recheck Slurm via the normal read-only transport. A cache cannot wake the model."""
        record = assistant.records.get(item["host"])
        if not record or not pinned(item, assistant):
            return
        live = next((row for row in rows(record["jobs"]) if matches(item, record, row)), None)
        if live:
            if item["state"] != live["state"] or item["detail"]:
                async with self.store.transaction():
                    await ledger.transition(self.store, item, "watching", state=live["state"])
            return
        if not assistant.confirmation(item):
            return
        if self.hints.get(item["key"], 0) >= record["checked"]:
            return
        self.hints[item["key"]] = record["checked"]
        try:
            observed = await self.plans.slurm.request(
                item["host"],
                {
                    "action": "observe_external",
                    "root": ".",
                    "scheduler_job_id": item["job_id"],
                    "identity": item["identity"],
                },
            )
        except (AgentError, OSError, TimeoutError):
            observed = {}
        verified = (
            observed.get("known")
            and observed.get("terminal")
            and observed.get("identity") == item["identity"]
            and observed.get("scheduler_state") in TERMINAL_STATES
        )
        async with self.store.transaction():
            if verified:
                await ledger.transition(
                    self.store,
                    item,
                    "observed",
                    "Slurm 已确认结束",
                    state=observed["scheduler_state"],
                    success=bool(observed.get("finished_ok")),
                )
            else:
                await ledger.transition(
                    self.store, item, "watching", "等待 Slurm 再次核对作业身份和结果"
                )

    async def refresh(self, *, dispatch: bool = True) -> None:
        if dispatch:
            async with self.processing:
                assistant, policies, items = await self.checkpoint()
                await self.process(policies, items, assistant)
        else:
            await self.checkpoint()
        self.checked = time.time()
        self.error = ""
        # On reopen both desktop shells stop polling /__desktop/monitor. Reuse the
        # existing continuation clock until the tray has its verified receipt.
        wake = getattr(self.state, "desktop_wake", None)
        if dispatch and wake and not wake.background:
            await wake.resume_receipt(self.state)

    async def checkpoint(self) -> tuple[AssistantSnapshot, dict, list[dict]]:
        """Serialize file writes without keeping controls locked during SSH verification."""
        async with self.lock:
            assistant = await self.snapshot()
            policies, items = await self.index(assistant)
            await self.publish(policies, items, assistant)
            return assistant, policies, items

    async def process(
        self, policies: dict, items: list[dict], assistant: AssistantSnapshot
    ) -> None:
        follows = []
        checks = self.plans.continuation_checks
        wake = getattr(self.state, "desktop_wake", None)

        def allowed(item: dict) -> bool:
            return not wake or not wake.background or item["project_id"] in wake.projects

        await self.batches.tick(policies, items, assistant)
        for item in items:
            policy = policies.get(item["project_id"])
            if (
                item["source"] == "batch"
                or not policy
                or not policy["enabled"]
                or policy["paused_until"] > time.time()
                or not allowed(item)
                or item["status"] != "watching"
                or item["key"] in self.paused_plans
            ):
                continue
            if item["source"] == "follow":
                follows.append(item)
            elif assistant.confirmation(item) and self.hints.get(item["key"], 0) < time.time() - 60:
                # A hint may shorten a polling timer, never complete a step.
                self.hints[item["key"]] = time.time()
                checks.add((item["session_id"], item["generic_job_id"]))
        if follows:
            gate = asyncio.Semaphore(3)

            async def inspect(item: dict) -> None:
                async with gate:
                    await self.inspect_follow(item, assistant)

            await asyncio.gather(*(inspect(item) for item in follows))
            async with self.lock:
                policies, _, items = await self.context()
                await self.publish(policies, items, await self.snapshot())
        ready = defaultdict(list)
        for item in items:
            policy = policies.get(item["project_id"])
            if (
                item["source"] != "batch"
                and policy
                and allowed(item)
                and policy["enabled"]
                and policy["paused_until"] <= time.time()
                and item["status"] != "watching"
                and item["key"] not in self.paused_plans
            ):
                ready[item["project_id"]].append(item)
        # Private result snapshots precede additional lead turns. Never stall the
        # scheduler, confirmation of other jobs, or the project's original plan.
        held = await self.results.tick(policies, ready)
        for project, batch in ready.items():
            batch = [item for item in batch if item["key"] not in held]
            if not batch:
                continue
            policy = policies[project]
            replies = await reconcile(
                self.state,
                project,
                policy["lead_id"],
                batch,
                instruction=policy["instruction"],
                on_failure=policy["on_failure"],
                policy_revision=policy["revision"],
            )
            async with self.store.transaction():
                for item in batch:
                    reply = replies.get(item["key"])
                    if reply:
                        await ledger.transition(
                            self.store,
                            item,
                            reply["status"],
                            reply["detail"],
                            request_id=reply.get("request_id"),
                        )
        if len(self.hints) > len(items) + 64:
            active = {x["key"] for x in items}
            self.hints = {key: value for key, value in self.hints.items() if key in active}

    async def watch(self) -> None:
        while True:
            self.changed.clear()
            try:
                await self.refresh()
            except Exception:
                self.error = "接续检查未完成，稍后自动重试"
                logger.exception("Continuation check deferred")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.changed.wait(), POLL)

    def start(self) -> None:
        self.task = asyncio.create_task(self.watch())

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
            self.task = None
        await self.results.stop()
        await self.batches.stop()

    async def close(self) -> None:
        await self.stop()
        # A job may have been submitted just before the user quit the app.
        if self.folder:
            try:
                await self.refresh(dispatch=False)
            except Exception:
                logger.exception("Could not checkpoint desktop continuation manifest")
