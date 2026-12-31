"""Validate and persist immutable revisions of user-authored calculation plans."""

from typing import TYPE_CHECKING
from uuid import NAMESPACE_URL, uuid4, uuid5

from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.plans.authority import auto_queue, auto_request
from chemistry_agent.compute.plans.models import (
    PlanDraft,
    PlanExtension,
    PlanFigure,
    PlanNode,
)
from chemistry_agent.core.errors import AgentError
from chemistry_agent.knowledge.memory.capture import safely_capture_plan
from chemistry_agent.monitoring.events import (
    utc_now,
)

if TYPE_CHECKING:
    from chemistry_agent.compute.plans.service import CalculationPlans


async def draft(plans: "CalculationPlans", args: PlanDraft, context: ToolContext) -> dict:
    if any(n.kind == "vasp" for n in args.nodes):
        raise AgentError(
            "legacy_backend_disabled",
            "请使用 task 或 job 节点写脚本执行 VASP，旧专用节点已停用。",
            422,
        )
    session, identifier = context.session_id, str(args.plan_id or uuid4())
    if auto_queue.get() and not args.plan_id:
        identifier = str(
            uuid5(NAMESPACE_URL, f"plan:{session}:{auto_request.get() or context.run_id}")
        )
    async with plans.lock(session, identifier):
        if auto_queue.get() and not args.plan_id:
            path = plans.chat.directory(session, "plans") / f"{identifier}.json"
            if path.is_file():
                return plans.public(plans.chat.load(session, "plans", identifier))
        old = plans.chat.load(session, "plans", identifier) if args.plan_id else None
        if old:
            plans.require_current_backend(old)
        if old and (old["status"] != "draft" or old["revision"] != args.expected_revision):
            raise AgentError(
                "plan_revision_conflict", "方案已确认或版本已变化，请读取当前方案。", 409
            )
        queue = auto_queue.get()
        for node in args.nodes:
            if node.execution_host and node.execution_host not in plans.slurm.hosts():
                raise AgentError("job_host_unknown", "请先登记研究步骤使用的 SSH 服务器。", 422)
            for reference in node.inputs.values():
                if reference.structure_id:
                    plans.chat.load(session, "structures", str(reference.structure_id))
            if node.job:
                if node.job.adopted:
                    raise AgentError(
                        "use_job_adopt", "已有作业请用 calculation_job_adopt 登记。", 422
                    )
                if node.job.host not in plans.slurm.hosts():
                    raise AgentError("job_host_unknown", "请先登记 SSH 服务器。", 422)
                if queue and node.job.resources.queue != queue:
                    raise AgentError("wrong_queue", f"本轮只授权 {queue} 队列。", 422)
            if node.calculation:
                raise AgentError("legacy_backend_removed", "请使用 task/job 节点执行计算。", 410)
        previous = {node["id"]: node for node in old["nodes"]} if old else {}
        nodes = [node.stored_record(previous.get(node.id)) for node in args.nodes]
        changed = [node["id"] for node in nodes if previous.get(node["id"]) != node]
        removed = sorted(previous.keys() - {node["id"] for node in nodes})
        revision = old["revision"] + 1 if old else 1
        plan = {
            "id": identifier,
            "revision": revision,
            "title": args.title,
            "goal": args.goal,
            "research_systems": args.research_systems
            or (old.get("research_systems", []) if old else []),
            "research_tasks": args.research_tasks or (old.get("research_tasks", []) if old else []),
            "status": "running" if queue else "draft",
            "max_parallel": None if queue else args.max_parallel,
            "repair_limit": args.repair_limit,
            **(
                {
                    "auto_queue": queue,
                    "approved_at": utc_now(),
                    "approved_revision": revision,
                    "authorized_run": context.run_id,
                }
                if queue
                else {}
            ),
            "nodes": nodes,
            **(
                {
                    "task_agents": {
                        node["id"]: old["task_agents"][node["id"]]
                        for node in nodes
                        if node["kind"] == "task" and node["id"] in old["task_agents"]
                    }
                }
                if old and old.get("task_agents")
                else {}
            ),
            "snapshots": {},
            "changed_nodes": changed,
            "removed_nodes": removed,
            "created_at": old["created_at"] if old else utc_now(),
            "runtime": {node.id: {"status": "pending"} for node in args.nodes},
            "history": (old["history"] if old else [])
            + [
                {
                    "revision": revision,
                    "changed_nodes": changed,
                    "removed_nodes": removed,
                    "at": utc_now(),
                }
            ],
        }
        if old:
            # Immutable revision bodies permit later audit of conversation edits.
            plans.chat.save(session, "plan_versions", str(uuid4()), old)
        plans.save(session, plan)
        await safely_capture_plan(plans.store, session, plan)
        return plans.public(plan)


async def extend(plans: "CalculationPlans", args: PlanExtension, context: ToolContext) -> dict:
    from chemistry_agent.monitoring.job_events import job_event_target

    session, identifier = context.session_id, str(args.plan_id)
    requested = args.parsed_nodes()
    for node in requested:
        node.depends_on = sorted(
            set(node.depends_on)
            | {ref.node for ref in node.inputs.values() if ref.node}
            | {ref.node for ref in node.files if ref.node}
        )
    if job_event_target.get() != (session, identifier):
        raise AgentError("extension_scope", "请在此方案的任务结束回合追加步骤。", 403)
    async with plans.lock(session, identifier):
        plan = plans.chat.load(session, "plans", identifier)
        plans.require_current_backend(plan)
        if not plan.get("auto_queue") or plan["status"] in {"paused", "stopping", "stopped"}:
            raise AgentError("extension_not_authorized", "未授权自动后续计算，请提出草稿。", 403)
        existing = {node["id"] for node in plan["nodes"]}
        if existing & {node.id for node in requested}:
            # Stable node IDs make repeated tool calls idempotent.
            proposed = {node.id: node.stored_record() for node in requested}
            old = {
                node["id"]: PlanNode.model_validate(
                    {k: v for k, v in node.items() if k in PlanNode.model_fields}
                ).stored_record()
                for node in plan["nodes"]
                if node["id"] in proposed
            }
            if old == proposed:
                return {
                    "id": identifier,
                    "revision": plan["revision"],
                    "status": plan["status"],
                    "added_nodes": [node.id for node in requested],
                }
            raise AgentError("node_id_conflict", "已有节点保持不变，请使用新节点 ID。", 409)
        previous = [
            PlanNode.model_validate({k: v for k, v in node.items() if k in PlanNode.model_fields})
            for node in plan["nodes"]
        ]
        validated = PlanDraft(title=plan["title"], goal=plan["goal"], nodes=previous + requested)
        additions = validated.nodes[len(previous) :]
        for node in additions:
            if node.execution_host and node.execution_host not in plans.slurm.hosts():
                raise AgentError("job_host_unknown", "未登记此服务器。", 422)
            if node.job and node.job.adopted:
                raise AgentError("use_job_adopt", "已有作业请用 calculation_job_adopt 登记。", 422)
            if node.job and node.job.resources.queue != plan["auto_queue"]:
                raise AgentError("wrong_queue", "后续任务沿用已授权队列。", 422)
            if node.job and node.job.host not in plans.slurm.hosts():
                raise AgentError("job_host_unknown", "未登记此服务器。", 422)
            if node.calculation:
                raise AgentError("legacy_backend_removed", "请使用 task/job 节点执行计算。", 410)
        plans.chat.save(session, "plan_versions", str(uuid4()), plan)
        plan["nodes"].extend(node.stored_record() for node in additions)
        plan["runtime"].update({node.id: {"status": "pending"} for node in additions})
        plan["revision"] += 1
        plan["changed_nodes"] = [node.id for node in additions]
        plan["history"].append(
            {
                "revision": plan["revision"],
                "changed_nodes": plan["changed_nodes"],
                "removed_nodes": [],
                "reason": args.reason,
                "at": utc_now(),
            }
        )
        plan.update(status="running", reported=False)
        plan.pop("completed_at", None)
        plans.save(session, plan)
        return {
            "id": identifier,
            "revision": plan["revision"],
            "status": plan["status"],
            "added_nodes": [node.id for node in requested],
        }


async def add_figure(plans: "CalculationPlans", args: PlanFigure, context: ToolContext) -> dict:
    """Attach local post-processing to an existing result, including a future result."""
    session, identifier = context.session_id, str(args.plan_id)
    key = "plot_" + uuid5(NAMESPACE_URL, args.model_dump_json()).hex
    node = PlanNode(
        id=key,
        kind="analysis",
        title=args.title,
        code=args.code,
        inputs={"data": {"node": args.source_node, "output": "result"}},
        depends_on=[args.source_node],
    )
    async with plans.lock(session, identifier):
        plan = plans.chat.load(session, "plans", identifier)
        plans.require_current_backend(plan)
        if args.source_node not in plan["runtime"]:
            raise AgentError("missing_source", "找不到绘图所需的上游步骤。", 422)
        if key not in plan["runtime"]:
            plans.chat.save(session, "plan_versions", str(uuid4()), plan)
            plan.setdefault("figure_nodes", []).append(key)
            plan["nodes"].append(node.stored_record())
            plan["runtime"][key] = {"status": "pending"}
            plan["changed_nodes"], plan["removed_nodes"] = [key], []
            plan["revision"] += 1
            plan["history"].append(
                {
                    "revision": plan["revision"],
                    "changed_nodes": [key],
                    "removed_nodes": [],
                    "at": utc_now(),
                }
            )
            if plan["status"] in {"completed", "failed"}:
                plan["status"] = "running"
                plan.pop("completed_at", None)
            plan.pop("reported", None)
            plans.save(session, plan)
        return {"plan_id": identifier, "node_id": key, "status": plan["runtime"][key]["status"]}
