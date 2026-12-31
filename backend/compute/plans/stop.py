"""Stop only the calculation nodes recorded in one conversation plan."""

import asyncio
from typing import TYPE_CHECKING
from uuid import UUID

from pydantic import BaseModel

from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.plans.authority import auto_request, repair_target
from chemistry_agent.compute.plans.history import prior_attempts
from chemistry_agent.compute.plans.models import TERMINAL_STEP_STATES as TERMINAL
from chemistry_agent.core.errors import AgentError

if TYPE_CHECKING:
    from chemistry_agent.compute.plans.service import CalculationPlans


class PlanStop(BaseModel):
    plan_id: UUID


async def stop_plan(plans: "CalculationPlans", args: PlanStop, context: ToolContext) -> dict:
    if not auto_request.get() or repair_target.get():
        raise AgentError("stop_not_authorized", "仅可在用户对话回合中按要求停止本方案。", 403)
    session, identifier = context.session_id, str(args.plan_id)
    plans.require_current_backend(plans.chat.load(session, "plans", identifier))
    plans.stop_requests.add((session, identifier))
    event_tasks = plans.dispatcher.tasks_for(session, identifier)
    for task in event_tasks:
        task.cancel()
    if event_tasks:
        await asyncio.gather(*event_tasks, return_exceptions=True)
    async with plans.lock(session, identifier):
        plans.stop_requests.discard((session, identifier))
        plan = plans.chat.load(session, "plans", identifier)
        if plans.store:
            async with plans.store.transaction():
                await plans.store.db.execute(
                    "UPDATE agent_waits SET status='cancelled' WHERE session_id=? AND plan_id=?",
                    (session, identifier),
                )
                await plans.store.db.execute(
                    "UPDATE agent_events SET status='cancelled' "
                    "WHERE session_id=? AND plan_id=? "
                    "AND status NOT IN ('completed','superseded')",
                    (session, identifier),
                )
        plan["status"] = "stopping"
        plans.save(session, plan)
        result = {"verified_stopped": True, "active_scheduler": []}
        for state in plan["runtime"].values():
            for attempt in [state, *prior_attempts(state)]:
                if not attempt.get("generic_job_id"):
                    continue
                receipt = (
                    plans.chat.directory(session, "slurm_jobs")
                    / f"{attempt['generic_job_id']}.json"
                )
                if not receipt.exists():
                    continue
                record = plans.slurm.load(session, attempt["generic_job_id"])
                if record.get("scheduler_job_id") and not record.get("terminal"):
                    await plans.slurm.remote(record, "cancel")
                    record = await plans.slurm.inspect(session, record["id"])
                    if not record.get("terminal"):
                        result["verified_stopped"] = False
                        result["active_scheduler"].append(record["scheduler_job_id"])
                elif record["status"] == "uncertain":
                    result["verified_stopped"] = False

        if result["verified_stopped"]:
            plan["status"] = "stopped"
            for state in plan["runtime"].values():
                if state["status"] not in TERMINAL:
                    state["status"] = "stopped"
        plan["stop_result"] = result
        plans.save(session, plan)
        return {"status": plan["status"], **result}
