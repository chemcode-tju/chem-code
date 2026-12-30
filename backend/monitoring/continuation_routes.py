"""Local project continuation controls. External subscriptions grant no job-control rights."""

import asyncio
import time
from pathlib import PurePosixPath
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Request
from pydantic import Field

from chemistry_agent.analysis import result_policy, result_store
from chemistry_agent.compute.models import Name, StrictModel
from chemistry_agent.compute.routes import local_service
from chemistry_agent.compute.slurm.result_remote import follow_logs
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import batch_index
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.monitoring.continuation import Continuation, watch_description
from chemistry_agent.monitoring.continuation_snapshot import AssistantSnapshot, clean

router = APIRouter(prefix="/api/job-monitor/continuation", tags=["queue monitor"])


class Policy(StrictModel):
    enabled: bool = Field(strict=True)
    on_failure: bool = Field(strict=True)
    paused_until: int = Field(strict=True, ge=0, le=253402300799)
    revision: int = Field(strict=True, ge=0)
    instruction: str = Field(max_length=1000)
    collection: result_policy.CollectionPolicy | None = None


class Allocation(StrictModel):
    host: Name
    job_id: str = Field(pattern=r"^[0-9]{1,32}(?:[_+][0-9]{1,32})?$")
    submitted: str = Field(pattern=r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")


class Follow(Allocation):
    project_id: UUID


class FollowMany(StrictModel):
    project_id: UUID
    jobs: list[Allocation] = Field(min_length=1, max_length=50)


class UnfollowMany(StrictModel):
    project_id: UUID
    keys: list[UUID] = Field(min_length=1, max_length=50)


def service(request: Request) -> Continuation:
    local_service(request)
    coordinator = request.app.state.continuation
    if coordinator is None:
        raise AgentError("continuation_disabled", "请先在本机启用计算平台和 Agent。", 403)
    return coordinator


Coordinator = Annotated[Continuation, Depends(service)]


def describe(item: dict, policy: dict, assistant: AssistantSnapshot, monitor: Continuation) -> dict:
    status, reason = watch_description(item, policy, assistant, monitor.folder is not None)
    if item["key"] in monitor.paused_plans:
        status, reason = "paused", "方案已暂停"
    fields = (
        "key",
        "project_id",
        "session_id",
        "session_title",
        "plan_id",
        "node_id",
        "title",
        "host",
        "job_id",
        "state",
        "updated",
        "source",
    )
    return {**{key: item[key] for key in fields}, "status": status, "reason": reason}


@router.get("")
async def overview(monitor: Coordinator) -> dict:
    assistant = await monitor.snapshot()
    async with monitor.store.lock:
        projects = await ledger.projects(monitor.store)
        active = await ledger.items(monitor.store)
        items = [item for item in active if item["source"] != "batch"]
        history = await ledger.items(monitor.store, history=True)
        batches = await batch_index.batches(monitor.store)
        results = await result_store.receipts(
            monitor.store, list({item["key"] for item in items + history})
        )
    jobs = [
        describe(item, projects[item["project_id"]], assistant, monitor)
        for item in items
        if item["project_id"] in projects
    ]
    fields = (
        "project_id",
        "session_id",
        "job_id",
        "host",
        "title",
        "status",
        "detail",
        "state",
        "request_id",
        "plan_id",
        "node_id",
        "source",
        "success",
    )
    events = [
        {"id": item["key"], "at": item["updated"], **{key: item[key] for key in fields}}
        for item in history
        if item["project_id"] in projects
    ]
    for entry in jobs + events:
        key = entry.get("key") or entry["id"]
        if key in results:
            result = results[key]
            project = projects[entry["project_id"]]
            entry["collection"] = {
                **result, "can_retry": bool(
                    result["can_retry"] and entry["status"] != "skipped"
                    and project["enabled"] and project["collection"]["enabled"]
                    and project["paused_until"] <= time.time()
                    and (project["on_failure"] or entry.get("success", True))
                ),
            }
    tracked = {(item["host"], item["job_id"]) for item in active}
    project_rows = []
    for project in projects.values():
        view = ledger.project_view(project, jobs, events, time.time())
        if view["status"] == "idle" and any(
            b["project_id"] == project["id"] and b["status"] in batch_index.ACTIVE
            for b in batches
        ):
            view.update(status="waiting", reason="等待整批作业汇报")
        project_rows.append(view)
    if monitor.error:
        assistant.info["wake_error"] = monitor.error
    return {
        "desktop": monitor.folder is not None,
        "updated": monitor.checked,
        "assistant": assistant.info,
        "projects": project_rows,
        "batches": batches,
        "jobs": jobs,
        "events": events,
        "available": [
            job for job in assistant.available() if (job["host"], job["job_id"]) not in tracked
        ],
    }


@router.put("/projects/{project_id}")
async def configure(project_id: UUID, change: Policy, monitor: Coordinator) -> dict:
    project, now = str(project_id), time.time()
    boundary = ""
    if change.collection and change.collection.enabled and change.collection.choice:
        _, boundary = await result_policy.target(monitor.state, change.collection.choice)
    async with monitor.store.transaction():
        policy = (await ledger.projects(monitor.store)).get(project)
        if not policy:
            raise AgentError("lead_missing", "项目没有可用的本地主对话。", 404)
        if policy["revision"] != change.revision:
            raise AgentError("continuation_changed", "接续设置已更改，请刷新后重试。", 409)
        since = policy["since"] if policy["enabled"] else now
        paused = change.paused_until if change.enabled and change.paused_until > now else 0
        await monitor.store.db.execute(
            "INSERT INTO continuation_policies(project_id,lead_id,enabled,paused_until,"
            "on_failure,instruction,revision,updated,since) VALUES(?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(project_id) DO UPDATE SET lead_id=excluded.lead_id,"
            "enabled=excluded.enabled,paused_until=excluded.paused_until,"
            "on_failure=excluded.on_failure,instruction=excluded.instruction,"
            "revision=excluded.revision,updated=excluded.updated,since=excluded.since",
            (
                project,
                policy["lead_id"],
                change.enabled,
                paused,
                change.on_failure,
                change.instruction.strip(),
                change.revision + 1,
                now,
                since,
            ),
        )
        if change.collection is not None:
            await result_policy.save_policy(monitor.store, project, change.collection, boundary)
        collecting = (
            change.collection.enabled if change.collection else policy["collection"]["enabled"]
        )
        await result_store.reconfigure(
            monitor.store, project, disabled=not (change.enabled and collecting),
            on_failure=change.on_failure,
        )
    monitor.results.invalidate(project)
    monitor.batches.invalidate(project)
    await monitor.refresh(dispatch=False)
    monitor.changed.set()
    return await overview(monitor)


@router.post("/projects/{project_id}/results/{key}/retry")
async def retry_result(project_id: UUID, key: UUID, monitor: Coordinator) -> dict:
    async with monitor.store.transaction():
        await result_store.retry(monitor.store, str(project_id), str(key))
    monitor.changed.set()
    return await overview(monitor)


@router.post("/batches")
async def register_batch(args: batch_index.CreateBatch, monitor: Coordinator) -> dict:
    return {"batch": await batch_index.register(monitor, str(args.project_id), args)}


@router.post("/batches/{key}/cancel")
async def cancel_batch(key: UUID, args: batch_index.BatchAction, monitor: Coordinator) -> dict:
    group = await batch_index.control(monitor, str(args.project_id), str(key), "cancel")
    return {"batch": group}


@router.post("/batches/{key}/retry")
async def retry_batch(key: UUID, args: batch_index.BatchAction, monitor: Coordinator) -> dict:
    group = await batch_index.control(monitor, str(args.project_id), str(key), "retry")
    return {"batch": group}


async def follow_identity(
    monitor: Continuation, assistant: AssistantSnapshot, args: Follow
) -> tuple[dict, dict]:
    target = next(
        (
            row
            for row in assistant.available()
            if row["host"] == args.host
            and row["job_id"] == args.job_id
            and row["submitted"] == args.submitted
        ),
        None,
    )
    if not target:
        raise AgentError("stale_allocation", "队列已变化，请刷新后选择当前作业。", 409)
    result = await monitor.plans.slurm.request(
        args.host,
        {
            "action": "observe_external",
            "root": ".",
            "scheduler_job_id": args.job_id,
            "submitted_at": args.submitted,
        },
    )
    identity = result.get("identity") or {}
    if (
        not result.get("known")
        or result.get("terminal")
        or not identity.get("cluster")
        or identity.get("user") != assistant.records[args.host]["account"]
        or identity.get("submitted_at") != args.submitted
        or identity.get("scheduler_job_id") != args.job_id
    ):
        raise AgentError("allocation_mismatch", "无法核实当前账号的活动作业，请刷新后重试。", 409)
    directory = PurePosixPath(identity.get("remote_directory") or ".")
    if not directory.is_absolute() or "archive" in {p.casefold() for p in directory.parts}:
        raise AgentError("follow_directory", "作业目录不可用。", 409)
    # Keep path hints separate from the stable identity. A finished job may
    # only be present in sacct, which need not retain its expanded log paths.
    return identity, {**target, "scheduler_logs": follow_logs(result)}


async def register_follow(
    args: Follow, monitor: Continuation, assistant: AssistantSnapshot
) -> None:
    project = str(args.project_id)
    async with monitor.store.lock:
        policy = (await ledger.projects(monitor.store)).get(project)
    if not policy or not policy["enabled"]:
        raise AgentError("follow_disabled", "请先为此项目开启自动接续。", 409)
    identity, job = await follow_identity(monitor, assistant, args)
    async with monitor.store.transaction():
        current = (await ledger.projects(monitor.store)).get(project)
        if (
            not current
            or current["revision"] != policy["revision"]
            or current["lead_id"] != policy["lead_id"]
        ):
            raise AgentError("continuation_changed", "接续设置已更改，请刷新后重试。", 409)
        if await monitor.store._one(
            f"SELECT 1 FROM continuation_items WHERE host=? AND job_id=? AND {ledger.PENDING}",
            (args.host, args.job_id),
        ):
            raise AgentError("follow_conflict", "该作业已在接续列表中。", 409)
        lead = await monitor.store._one(
            "SELECT title FROM sessions WHERE id=?", (policy["lead_id"],)
        )
        await ledger.register(
            monitor.store,
            {
                "key": str(uuid4()),
                "source": "follow",
                "project_id": project,
                "session_id": policy["lead_id"],
                "session_title": lead["title"],
                "title": job["title"],
                "host": args.host,
                "alias": assistant.aliases[args.host],
                "job_id": args.job_id,
                "user": identity["user"],
                "submitted": args.submitted,
                "name": "",
                "identity": identity,
                "scheduler_logs": job["scheduler_logs"],
                "generic_job_id": "",
                "plan_id": "",
                "node_id": "",
                "state": clean(job["state"]),
            },
        )


@router.post("/follows")
async def follow(args: Follow, monitor: Coordinator) -> dict:
    await register_follow(args, monitor, await monitor.snapshot())
    await monitor.refresh(dispatch=False)
    monitor.changed.set()
    return await overview(monitor)


@router.post("/follows/batch")
async def follow_many(args: FollowMany, monitor: Coordinator) -> dict:
    assistant = await monitor.snapshot()
    slots = asyncio.Semaphore(3)
    jobs = {(job.host, job.job_id, job.submitted): job for job in args.jobs}

    async def register(job: Allocation) -> dict | None:
        try:
            async with slots:
                await register_follow(
                    Follow(project_id=args.project_id, **job.model_dump()), monitor, assistant
                )
        except (AgentError, OSError, TimeoutError) as exc:
            # A failed node does not discard successes or leak raw SSH diagnostics.
            detail = (
                exc.message
                if isinstance(exc, AgentError) and exc.status_code < 500
                else "服务器暂不可用，请稍后重试"
            )
            return {"host": job.host, "job_id": job.job_id, "detail": detail}
        return None

    results = await asyncio.gather(*(register(job) for job in jobs.values()))
    errors = [row for row in results if row]
    await monitor.refresh(dispatch=False)
    monitor.changed.set()
    return {
        **await overview(monitor),
        "batch": {"changed": len(results) - len(errors), "errors": errors},
    }


async def remove_follow(monitor: Continuation, row: dict) -> None:
    if row["request_id"] or row["status"] not in ("watching", "blocked", "observed"):
        raise AgentError("follow_closed", "本次接续已进入对话或已经结束。", 409)
    await ledger.transition(monitor.store, row, "skipped", "已取消关注，远端作业不受影响")
    monitor.changed.set()


@router.post("/follows/remove")
async def unfollow_many(args: UnfollowMany, monitor: Coordinator) -> dict:
    errors = []
    keys = {str(key) for key in args.keys}
    async with monitor.store.transaction():
        for key in keys:
            entry = await monitor.store._one(
                "SELECT * FROM continuation_items WHERE key=? AND project_id=? AND source='follow'",
                (key, str(args.project_id)),
            )
            try:
                if not entry:
                    raise AgentError("follow_missing", "没有找到此关注记录。", 404)
                await remove_follow(monitor, dict(entry))
            except AgentError as exc:
                errors.append(
                    {
                        "key": key,
                        "host": entry["host"] if entry else "",
                        "job_id": entry["job_id"] if entry else "",
                        "detail": exc.message,
                    }
                )
    await monitor.refresh(dispatch=False)
    return {
        **await overview(monitor),
        "batch": {"changed": len(keys) - len(errors), "errors": errors},
    }


@router.delete("/follows/{key}")
async def unfollow(key: UUID, monitor: Coordinator) -> dict:
    async with monitor.store.transaction():
        entry = await monitor.store._one(
            "SELECT * FROM continuation_items WHERE key=? AND source='follow'", (str(key),)
        )
        if not entry:
            raise AgentError("follow_missing", "没有找到此关注记录。", 404)
        await remove_follow(monitor, dict(entry))
    await monitor.refresh(dispatch=False)
    return await overview(monitor)


@router.post("/check")
async def check(monitor: Coordinator) -> dict:
    # No new grants, model turns, or SSH queries arise just from opening the panel.
    monitor.hints.clear()
    await monitor.refresh(dispatch=False)
    monitor.changed.set()
    return await overview(monitor)
