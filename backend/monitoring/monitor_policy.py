"""Local timing preferences shared by the queue view and the platform workers."""

import asyncio

from pydantic import Field

from chemistry_agent.compute.models import StrictModel
from chemistry_agent.compute.slurm.job_history import RETRY_SECONDS, SYNC_SECONDS
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.store import Store

PLAN_SWEEP_SECONDS = 5
QUEUE_INTERVALS = (0, 30, 60, 120, 300, 900, 1800, 3600)
JOB_INTERVALS = (30, 60, 120, 300, 900, 1800, 3600, 7200, 21600)
HISTORY_INTERVALS = (3600, 7200, 10800, SYNC_SECONDS, 43200, 86400)


class Timing(StrictModel):
    queue_seconds: int = Field(default=60, strict=True)
    job_seconds: int = Field(default=30, strict=True)
    history_seconds: int = Field(default=SYNC_SECONDS, strict=True)
    revision: int = Field(default=0, ge=0, strict=True)


async def load_timing(store: Store) -> Timing:
    """The caller owns the store lock or transaction."""
    row = await store._one("SELECT * FROM monitor_timing WHERE id=1")
    if not row:
        return Timing()
    return Timing(**{key: row[key] for key in Timing.model_fields})


async def update_timing(state, change: Timing) -> None:
    if change.model_fields_set != set(Timing.model_fields):
        raise AgentError("monitor_incomplete", "请完整提交监控设置。", 422)
    if (
        change.queue_seconds not in QUEUE_INTERVALS
        or change.job_seconds not in JOB_INTERVALS
        or change.history_seconds not in HISTORY_INTERVALS
    ):
        raise AgentError("monitor_interval_invalid", "请选择支持的检查间隔。", 422)
    store = state.store
    async with store.transaction():
        current = await load_timing(store)
        if current.revision != change.revision:
            raise AgentError("monitor_changed", "配置已变更，请重新打开监控设置。", 409)
        updated = change.model_copy(update={"revision": current.revision + 1})
        await store.db.execute(
            "INSERT OR REPLACE INTO monitor_timing "
            "(id,queue_seconds,job_seconds,history_seconds,revision) VALUES(1,?,?,?,?)",
            (updated.queue_seconds, updated.job_seconds, updated.history_seconds, updated.revision),
        )
    state.calculation_chat.plans.timing = updated
    state.job_history.set_interval(updated.history_seconds)


async def monitoring(state) -> dict:
    from chemistry_agent.compute.execution.plan_index import read_plans
    from chemistry_agent.monitoring.monitor_schedules import slurm_instruction
    from chemistry_agent.monitoring.monitor_worker import poll_seconds
    from chemistry_agent.monitoring.notifications import local_sessions

    plans = state.calculation_chat.plans
    history = state.job_history
    sessions = await local_sessions(state.store)
    records, unreadable = await asyncio.to_thread(read_plans, state.calculation_chat.root, sessions)
    active = [
        step
        for plan in records
        for step in plan["runtime"].values()
        if step.get("generic_job_id") and step["status"] == "running"
    ]
    async with state.store.lock:
        instruction = await slurm_instruction(state.store)
        schedules = await state.store._one(
            "SELECT count(*) AS count, min(next_at) AS next_at FROM monitor_schedules "
            "WHERE enabled=1"
        )
    return {
        "timing": plans.timing.model_dump(),
        "defaults": Timing().model_dump(),
        "choices": {
            "queue_seconds": QUEUE_INTERVALS,
            "job_seconds": JOB_INTERVALS,
            "history_seconds": HISTORY_INTERVALS,
        },
        "platform_running": bool(plans.task and not plans.task.done()),
        "sweep_seconds": PLAN_SWEEP_SECONDS,
        "last_sweep": plans.last_sweep,
        "active_jobs": len(active),
        "unreadable": unreadable,
        "last_check": max((step["job"].get("checked_at") or "" for step in active), default=""),
        "remote_jobs": sum(step.get("monitor_host") not in (None, "local") for step in active),
        "bridge_enabled": bool(plans.slurm_bridge),
        "remote_seconds": poll_seconds,
        "history": {
            "hosts": history.hosts,
            "running": bool(history.worker and not history.worker.done()),
            "retry_seconds": RETRY_SECONDS,
            "last_attempts": history.last_attempts,
            "next_at": history.next_at,
        },
        "wakes": {
            "enabled": state.settings.platform_agent_enabled and state.settings.automation_enabled,
            "count": schedules["count"],
            "next_at": schedules["next_at"],
            "instruction": instruction,
        },
    }
