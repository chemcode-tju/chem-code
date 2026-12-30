"""Durable, single-host milestones. Only Slurm can attest to membership or completion."""

from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict
from typing import TYPE_CHECKING, Annotated
from uuid import NAMESPACE_URL, UUID, uuid5

from pydantic import Field, field_validator, model_validator

from chemistry_agent.analysis import result_fetch
from chemistry_agent.compute.models import Name, StrictModel
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.monitoring.continuation_snapshot import AssistantSnapshot

if TYPE_CHECKING:
    from chemistry_agent.monitoring.continuation import Continuation
    from chemistry_agent.storage.store import Store

JobNumber = Annotated[str, Field(pattern=r"^[0-9]{1,32}(?:_[0-9]{1,32})?$")]
SubmitTime = Annotated[str, Field(pattern=r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")]
ACTIVE = ("watching", "collecting", "queued", "running")
PUBLIC = (
    "id",
    "project_id",
    "host",
    "origin",
    "title",
    "instruction",
    "status",
    "total",
    "detail",
    "report_id",
    "request_id",
    "progress_id",
    "report_after",
    "created_at",
    "updated_at",
)


class Plan(StrictModel):
    host: Name
    job_ids: list[JobNumber] = Field(min_length=2, max_length=50)
    submitted: dict[JobNumber, SubmitTime] = Field(default_factory=dict, max_length=50)
    title: str = Field(default="", max_length=100)
    instruction: str = Field(default="", max_length=1000)
    report_after: int = Field(default=0, strict=True, ge=0, le=253402300799)

    @field_validator("title", "instruction")
    @classmethod
    def plain_text(cls, value: str) -> str:
        if any(not c.isprintable() and c not in "\r\n\t" for c in value):
            raise ValueError("汇报内容包含无效字符。")
        return value.strip()

    @model_validator(mode="after")
    def exact_allocations(self) -> Plan:
        ids = set(self.job_ids)
        if (
            len(ids) != len(self.job_ids)
            or any("_" in key and key.partition("_")[0] in ids for key in ids)
            or set(self.submitted) - ids
        ):
            raise ValueError("请使用不同的作业编号，不要混选数组编号和它的子任务。")
        return self


class CreateBatch(Plan):
    project_id: UUID


class BatchAction(StrictModel):
    project_id: UUID


def public(group: dict, members: list[dict]) -> dict:
    items = [
        {k: row.get(k) for k in ("job_id", "state", "exit_code", "submitted")}
        for row in sorted(members, key=lambda m: tuple(map(int, m["job_id"].split("_"))))
    ]
    return {
        **{key: group[key] for key in PUBLIC},
        "done": sum(row["state"] in TERMINAL_STATES for row in items),
        "job_ids": [row["job_id"] for row in items],
        "members": items,
    }


async def batches(store: Store, project: str = "", key: str = "") -> list[dict]:
    """Caller holds store.lock. No directory, credentials, raw logs or model prompt in the UI."""
    groups = await ledger.fetch(
        store,
        "SELECT b.* FROM continuation_batches b JOIN project_message_members m "
        "ON b.project_id=m.project_id AND b.session_id=m.id AND m.id=m.lead_id "
        "WHERE m.owner_id IS NULL AND (?='' OR b.project_id=?) AND (?='' OR b.id=?) "
        "ORDER BY b.status IN ('watching','collecting','queued','running') DESC, "
        "b.updated_at DESC LIMIT 250",
        (project, project, key, key),
    )
    if not groups:
        return []
    members = defaultdict(list)
    for row in await ledger.fetch(
        store,
        "SELECT job_id,state,submission AS submitted,json_extract(data,'$.batch_id') AS batch_id,"
        "json_extract(data,'$.exit_code') AS exit_code FROM continuation_items "
        "WHERE source='batch' "
        "AND json_extract(data,'$.batch_id') IN (SELECT value FROM json_each(?))",
        (json.dumps([group["id"] for group in groups]),),
    ):
        members[row["batch_id"]].append(row)
    return [public(group, members[group["id"]]) for group in groups]


async def active(store: Store) -> dict[str, dict]:
    """Caller holds the store lock."""
    rows = await ledger.fetch(
        store,
        "SELECT * FROM continuation_batches "
        "WHERE status IN ('watching','collecting','queued','running')",
    )
    return {row["id"]: row for row in rows}


def cohort(group: dict, members: list[dict]) -> bool:
    return (
        len(members) == group["total"]
        and len({row["job_id"] for row in members}) == len(members)
        and len({(row["alias"], row["user"], row["identity"]["cluster"]) for row in members}) == 1
        and all(
            row["batch_id"] == group["id"]
            and row["host"] == group["host"]
            and row["project_id"] == group["project_id"]
            and row["session_id"] == group["session_id"]
            for row in members
        )
    )


async def verify(monitor: Continuation, assistant: AssistantSnapshot, plan: Plan) -> list[dict]:
    record = assistant.records.get(plan.host)
    alias = assistant.aliases.get(plan.host)
    if not record or not alias or not record.get("account"):
        raise AgentError("batch_host", "请先在监控助手中连接该服务器并刷新队列。", 409)
    slots = asyncio.Semaphore(3)

    async def observe(number: str) -> dict:
        async with slots:
            try:
                return await result_fetch.observe_history(
                    monitor.state,
                    plan.host,
                    number,
                    alias=alias,
                    user=record["account"],
                    submitted_at=plan.submitted.get(number, ""),
                    allow_active=True,
                )
            except (AgentError, OSError, TimeoutError) as exc:
                raise AgentError(
                    "batch_identity",
                    f"无法核对 {plan.host} #{number} 的账号和提交记录，整批未登记。",
                    409,
                ) from exc

    verified = await asyncio.gather(
        *(observe(number) for number in plan.job_ids), return_exceptions=True
    )
    for result in verified:
        if isinstance(result, BaseException):
            raise result
    if len({row["identity"]["cluster"] for row in verified}) != 1:
        raise AgentError("batch_host", "一个批次中的作业必须来自同一个集群。", 409)
    return verified


async def refresh(monitor: Continuation) -> None:
    await monitor.refresh(dispatch=False)
    monitor.changed.set()


async def ensure_free(store: Store, host: str, numbers: list[str]) -> None:
    if await store._one(
        "SELECT 1 FROM continuation_items WHERE host=? "
        f"AND job_id IN (SELECT value FROM json_each(?)) AND {ledger.PENDING}",
        (host, json.dumps(numbers)),
    ):
        raise AgentError("batch_conflict", "作业已有接续安排，请先核对原关注或批次。", 409)


async def register(monitor: Continuation, project: str, plan: Plan, *, lead: str = "") -> dict:
    """All-or-none, idempotent over the *observed* attempts, including completed history."""
    async with monitor.store.lock:
        policy = (await ledger.projects(monitor.store)).get(project)
    if not policy or not policy["enabled"] or (lead and policy["lead_id"] != lead):
        raise AgentError("batch_disabled", "请先为本项目的主对话开启自动接续。", 409)
    verified = await verify(monitor, await monitor.snapshot(), plan)
    attempts = sorted(json.dumps(row["identity"], sort_keys=True) for row in verified)
    key = uuid5(NAMESPACE_URL, f"chem-batch:{project}:{policy['lead_id']}:{plan.host}:{attempts}")
    title = " ".join(plan.title.split()) or f"{plan.host} · {len(verified)} 个作业"
    now = time.time()
    async with monitor.store.transaction():
        current = (await ledger.projects(monitor.store)).get(project)
        if not current or any(current[k] != policy[k] for k in ("lead_id", "revision")):
            raise AgentError("continuation_changed", "项目接续已变更，请刷新后重试。", 409)
        existing = await batches(monitor.store, project, str(key))
        if existing and existing[0]["status"] != "cancelled":
            return existing[0]
        await ensure_free(monitor.store, plan.host, plan.job_ids)
        await monitor.store.db.execute(
            "INSERT INTO continuation_batches "
            "(id,project_id,session_id,host,title,instruction,origin,total,status,detail,"
            "report_after,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'watching',?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET status='watching',detail=excluded.detail,"
            "title=excluded.title,instruction=excluded.instruction,origin=excluded.origin,"
            "report_after=excluded.report_after,updated_at=excluded.updated_at,"
            "next_retry=0,failures=0,request_id=NULL,attempt=attempt+1 WHERE status='cancelled'",
            (
                str(key),
                project,
                policy["lead_id"],
                plan.host,
                title,
                plan.instruction,
                "lead" if lead else "user",
                len(verified),
                "整批结束后由主对话汇报",
                plan.report_after,
                now,
                now,
            ),
        )
        for observed in verified:
            entry_id = str(uuid5(key, observed["job_id"]))
            await ledger.register(
                monitor.store,
                {
                    **observed,
                    "key": entry_id,
                    "project_id": project,
                    "batch_id": str(key),
                    "source": "batch",
                    "session_id": policy["lead_id"],
                    "session_title": policy["name"],
                    "generic_job_id": "",
                    "plan_id": "",
                    "node_id": "",
                    "name": "",
                },
            )
            if existing:
                await monitor.store.db.execute(
                    "UPDATE continuation_items SET status='watching',detail='',updated=?,at=0,"
                    "state=?,success=?,request_id=NULL,data=json_set(data,'$.exit_code',?) "
                    "WHERE key=? AND status='skipped'",
                    (now, observed["state"], observed["success"], observed["exit_code"], entry_id),
                )
        result = (await batches(monitor.store, project, str(key)))[0]
    await refresh(monitor)
    return result


async def control(
    monitor: Continuation, project: str, key: str, action: str, *, plan: Plan | None = None
) -> dict:
    """Stop local observation, explicitly retry, or revise the lead's own untriggered plan."""
    store = monitor.store
    now = time.time()
    async with store.transaction():
        found = await batches(store, project, key)
        if not found:
            raise AgentError("batch_missing", "没有找到该批次。", 404)
        group = found[0]
        if action == "cancel" and group["status"] in ("watching", "collecting"):
            status, detail = "cancelled", "已停止等候，远端作业不受影响"
        elif action == "retry" and group["status"] == "failed":
            policy = (await ledger.projects(store)).get(project)
            if not policy or not policy["enabled"]:
                raise AgentError("batch_disabled", "请先开启项目自动接续。", 409)
            await ensure_free(store, group["host"], group["job_ids"])
            status, detail = "watching", "等待再次核对整批作业"
        elif (
            action == "revise"
            and plan
            and group["origin"] == "lead"
            and group["status"] == "watching"
            and plan.host == group["host"]
            and set(plan.job_ids) == set(group["job_ids"])
        ):
            status, detail = "watching", "主对话已更新汇报安排"
            await store.db.execute(
                "UPDATE continuation_batches SET title=?,instruction=?,report_after=? WHERE id=?",
                (
                    " ".join(plan.title.split()) or group["title"],
                    plan.instruction,
                    plan.report_after,
                    key,
                ),
            )
        else:
            raise AgentError("batch_closed", "批次状态已变化，请刷新后重试。", 409)
        await store.db.execute(
            "UPDATE continuation_batches SET status=?, detail=?,updated_at=?,next_retry=0,"
            "failures=0,attempt=attempt+1,request_id=NULL WHERE id=?",
            (status, detail, now, key),
        )
        await store.db.execute(
            "UPDATE continuation_items SET status=?,detail=?,updated=?,request_id=NULL,at=0 "
            "WHERE source='batch' AND json_extract(data,'$.batch_id')=?",
            ("skipped" if status == "cancelled" else "watching", detail, now, key),
        )
        result = (await batches(store, project, key))[0]
    await refresh(monitor)
    return result
