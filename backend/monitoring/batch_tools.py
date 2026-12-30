"""Let the local project lead choose milestones inside the user's monitoring grant."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any, Literal
from uuid import UUID

from pydantic import Field, model_validator

from chemistry_agent.agents.tools import Tool, ToolContext
from chemistry_agent.compute.models import StrictModel
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring import batch_index
from chemistry_agent.monitoring import continuation_index as ledger
from chemistry_agent.projects.scope import current_project, external_review


class Milestone(StrictModel):
    action: Literal["list", "plan", "revise"] = "list"
    batch_id: UUID | None = None
    plan: batch_index.Plan | None = None
    offset: int = Field(default=0, ge=0, le=100000)

    @model_validator(mode="after")
    def operation(self) -> Milestone:
        if (self.action == "revise") != bool(self.batch_id) or (self.action == "list") != (
            self.plan is None
        ):
            raise ValueError("请为 plan 提供批次安排，为 revise 提供原批次 ID 和完整安排。")
        return self


def milestone_tool(state: Callable[[], Any]) -> Tool:
    async def schedule(args: Milestone, context: ToolContext) -> dict:
        scope = current_project.get()
        app = state()
        if (
            not scope
            or scope.role != "lead"
            or not scope.local
            or scope.owner_id
            or scope.session_id != context.session_id
            or scope.session_id != scope.lead_id
            or external_review.get()
            or scope.generated
            or not app.continuation
        ):
            raise AgentError("project_scope", "请在本机项目主对话中规划汇报。", 403)
        monitor = app.continuation
        async with app.store.lock:
            policy = (await ledger.projects(app.store)).get(scope.project_id)
            if not policy or policy["lead_id"] != scope.lead_id or not policy["enabled"]:
                raise AgentError("batch_disabled", "请先在本项目中启用主对话自动接续。", 409)
            if args.action == "list":
                groups = await batch_index.batches(app.store, scope.project_id)
                tracked = {(row["host"], row["job_id"]) for row in await ledger.items(app.store)}
        if args.action == "list":
            assistant = await monitor.snapshot()
            jobs = [
                row for row in assistant.available() if (row["host"], row["job_id"]) not in tracked
            ]
            return {
                "now_epoch_seconds": int(time.time()),
                "paused_until": policy["paused_until"],
                "collection_enabled": policy["collection"]["enabled"],
                "available": jobs[args.offset : args.offset + 50],
                "available_count": len(jobs),
                "milestones": [
                    {
                        k: row[k]
                        for k in (
                            "id",
                            "host",
                            "title",
                            "status",
                            "origin",
                            "job_ids",
                            "done",
                            "report_after",
                            "report_id",
                        )
                    }
                    for row in groups[args.offset : args.offset + 10]
                ],
            }
        if args.action == "revise":
            group = await batch_index.control(
                monitor, scope.project_id, str(args.batch_id), "revise", plan=args.plan
            )
        else:
            group = await batch_index.register(
                monitor, scope.project_id, args.plan, lead=scope.lead_id
            )
        return {
            k: group[k]
            for k in (
                "id",
                "host",
                "title",
                "origin",
                "status",
                "done",
                "total",
                "job_ids",
                "report_after",
            )
        }

    return Tool(
        "project_milestone",
        "Plan one project report per research milestone. list shows current queue and milestones. "
        "plan groups 2–50 authorized Slurm job_ids on one host. Pick the focus (instruction), "
        "title and earliest report_after (Unix seconds, 0 = as soon as all terminal). "
        "Pass submitted timestamps from list when available. revise changes your own waiting plan. "
        "Only schedule jobs in scope. No job control or per-job model calls.",
        Milestone,
        schedule,
        True,
    )
