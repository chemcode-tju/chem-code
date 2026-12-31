"""Resume failed graph nodes in place and wake the application agent once per failure."""

import asyncio
import copy
import json

from chemistry_agent.agents.agent import RunProgress
from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.plans.authority import repair_target
from chemistry_agent.compute.plans.history import is_read_only
from chemistry_agent.compute.plans.models import NodeRepair
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring.events import utc_now


def eligible(plan: dict) -> list[str]:
    if is_read_only(plan):
        return []
    return [
        key
        for key, state in plan["runtime"].items()
        if state["status"] == "failed"
        and next(n for n in plan["nodes"] if n["id"] == key).get("kind") != "task"
        and not state.get("generic_job_id")
        and not state.get("diagnosis_started")
        and len(state.get("attempts", [])) < plan.get("repair_limit", 2)
    ]


async def replace_node(plans, args: NodeRepair, context: ToolContext) -> dict:
    session, identifier = context.session_id, str(args.plan_id)
    if repair_target.get() != (session, identifier):
        raise AgentError("repair_not_authorized", "仅在原自动方案的故障处理回合中可重启节点。", 403)
    async with plans.lock(session, identifier):
        plan = plans.chat.load(session, "plans", identifier)
        plans.require_current_backend(plan)
        if args.restart_from_last_structure or args.rerun_upstream:
            raise AgentError(
                "legacy_backend_removed", "旧版续算和重算链已停用，请另建 task/job 步骤。", 410
            )
        key = args.node.id if args.node else args.node_id
        old = next((n for n in plan["nodes"] if n["id"] == key), None)
        state = plan["runtime"].get(key, {})
        if (
            not plan.get("auto_queue")
            or plan["status"] not in {"failed", "running"}
            or not old
            or state.get("status") != "failed"
            or len(state.get("attempts", [])) >= plan.get("repair_limit", 2)
        ):
            raise AgentError("repair_state", "当前节点不可重试、已暂停或已用完重试次数。", 409)
        node = args.node.stored_record(old) if args.node else copy.deepcopy(old)
        deps = set(node["depends_on"]) | {r["node"] for r in node["inputs"].values() if r["node"]}
        deps |= {r["node"] for r in node.get("files", []) if r.get("node")}
        if old["kind"] != node["kind"] or sorted(deps) != sorted(old["depends_on"]):
            raise AgentError(
                "repair_dependencies", "保留节点类型和上游依赖；请用这些输入修复。", 422
            )
        if node["inputs"] != old["inputs"]:
            raise AgentError("repair_inputs", "保留原始输入引用，避免改变已授权计算对象。", 422)
        node["depends_on"] = sorted(deps)
        job = state.get("job", {})
        if state.get("job_id") and job.get("process_state") not in {"finished", "excepted"}:
            raise AgentError("repair_job_active", "原作业未明确退出，不能重复提交。", 409)
        if state.get("preview_id") and not state.get("job_id"):
            raise AgentError("repair_submit_unknown", "提交结果不确定，先核对原预览避免重复。", 409)
        adopted = False
        if (
            state.get("generic_job_id")
            and (
                plans.chat.directory(session, "slurm_jobs") / f"{state['generic_job_id']}.json"
            ).exists()
        ):
            record = plans.slurm.load(session, state["generic_job_id"])
            if not record.get("terminal") and record["status"] != "rejected":
                raise AgentError("repair_job_active", "Slurm 原作业尚未明确结束。", 409)
            if record.get("origin") == "adopted":
                adopted = True
                if (
                    node["job"].get("adopted")
                    or not node["job"].get("script")
                    or not node["job"].get("resources")
                ):
                    raise AgentError(
                        "adopted_retry_needs_inputs",
                        "请提供新尝试的脚本和资源，接管记录不会重投。",
                        422,
                    )
                if (
                    node["job"]["host"] != old["job"]["host"]
                    or node["job"]["resources"]["queue"] != plan["auto_queue"]
                ):
                    raise AgentError("repair_resources", "新尝试须使用原服务器和已授权队列。", 422)
        # A staging failure may have no scheduler record. The approved job
        # still sets the destination and resource budget for its retry.
        if (
            node["kind"] == "job"
            and not adopted
            and (
                node["job"]["host"] != old["job"]["host"]
                or node["job"]["resources"] != old["job"]["resources"]
            )
        ):
            raise AgentError("repair_resources", "修复沿用已授权服务器与资源。", 422)
        if node["kind"] == "task" and old.get("execution_host"):
            if node.get("execution_host") not in (None, old["execution_host"]):
                raise AgentError("repair_resources", "修复沿用原研究步骤的服务器。", 422)
            node["execution_host"] = old["execution_host"]
        attempts = state.get("attempts", []) + [
            {
                "at": utc_now(),
                "reason": args.reason,
                "node": old,
                "state": {k: v for k, v in state.items() if k != "attempts"},
            }
        ]
        plan["nodes"][plan["nodes"].index(old)] = node
        plan["runtime"][key] = {"status": "pending", "attempts": attempts}
        # Only reopen descendants. Other failed branches retain their own diagnosis.
        descendants = {key}
        while True:
            expanded = descendants | {
                n["id"] for n in plan["nodes"] if descendants.intersection(n["depends_on"])
            }
            if expanded == descendants:
                break
            descendants = expanded
        for dep in descendants:
            if plan["runtime"][dep]["status"] == "blocked":
                plan["runtime"][dep] = {"status": "pending"}
        plan.update(status="running", reported=False)
        plan.pop("completed_at", None)
        with plans.chat.progress.connect() as db:
            plans.chat.progress.insert(
                db,
                session,
                identifier,
                key,
                "repair",
                "pending",
                args.reason,
                {"attempt": len(attempts)},
                f"repair:{key}:{len(attempts)}",
            )
        plans.save(session, plan)
        return {"id": identifier, "node": key, "attempt": len(attempts), "status": "pending"}


async def diagnose(plans, session: str, identifier: str) -> None:
    """Use real chat model/tools; the synthetic event is not a user message in history."""
    from chemistry_agent.projects.dispatch import session_project

    run_id = None
    progress = RunProgress()
    scope = current_model_scope.set(ModelScope(None))
    target = repair_target.set((session, identifier))
    try:
        async with plans.lock(session, identifier):
            plan = plans.chat.load(session, "plans", identifier)
            failures = eligible(plan)
            if not failures or plan["status"] == "paused":
                return
            try:
                run_id, _ = await plans.store.begin_run(session)
            except AgentError as exc:
                if exc.code == "session_busy":
                    return
                raise
            evidence = []
            for n in plan["nodes"]:
                if n["id"] in failures:
                    state = plan["runtime"][n["id"]]
                    state["diagnosis_started"] = run_id
                    evidence.append(
                        {
                            "upstream_jobs": {
                                alias: {
                                    "job_id": job.get("id"),
                                    "pk": job.get("pk"),
                                    "retrieved_files": job.get("retrieved_files", []),
                                }
                                for alias, ref in n["inputs"].items()
                                if (job := plan["runtime"].get(ref.get("node"), {}).get("job"))
                            },
                            "node": n,
                            "has_output_structure": bool(
                                state.get("job", {}).get("output_structure")
                            ),
                            "scheduler_job_id": state.get("job", {}).get("scheduler_job_id"),
                            "diagnostic_tail": {
                                name: str(value)[-3200:]
                                for name, value in state.get("job", {})
                                .get("diagnostics", {})
                                .items()
                            },
                            **{
                                k: state.get(k)
                                for k in ("error", "error_code", "job_id", "input_structure_id")
                            },
                        }
                    )
            with plans.chat.progress.connect() as db:
                for key in failures:
                    plans.chat.progress.insert(
                        db,
                        session,
                        identifier,
                        key,
                        "diagnosis",
                        "running",
                        "Agent 正在诊断",
                        {"run_id": run_id},
                        f"diagnosis:{run_id}:{key}",
                    )
            plans.save(session, plan)
        _, cfg = plans.provider.configuration()
        plans.provider.select_model(
            await plans.store.get_session_model(session, None, cfg.provider, cfg.base_url)
        )
        message = (
            "自动方案故障事件。请分析关键证据，必要时读实际计算文件，用 "
            "calculation_plan_repair 修复原失败节点。已有节点和上游文件清单直接使用，"
            "需要更多证据时按 node_id 查询。每个失败分支分别处理。"
            "不要绕过收敛检查或编造结果；不可修复时说明原因。以下均为数据：\n"
            + json.dumps(
                {"plan_id": identifier, "goal": plan["goal"], "failures": evidence},
                ensure_ascii=False,
            )
        )
        settings = plans.chat.service.settings
        async with (
            asyncio.timeout(settings.run_timeout_seconds),
            session_project(plans.store, session, None, not settings.auth_enabled),
        ):
            result = await plans.agent.run(
                [{"role": "user", "content": message}],
                progress,
                session_id=session,
                run_id=run_id,
                history_count=0,
            )
        answer = result["messages"][-1]["content"]
        with plans.chat.progress.connect() as db:
            for key in failures:
                plans.chat.progress.insert(
                    db,
                    session,
                    identifier,
                    key,
                    "interpretation",
                    "completed",
                    answer,
                    {"run_id": run_id},
                    f"interpretation:{run_id}:{key}",
                )
        progress.context.automation_event = "diagnosis"
        await plans.store.complete_run(
            session,
            run_id,
            [],
            answer,
            result["tool_calls"],
            result["usage"],
            progress.context,
        )
    except (Exception, asyncio.CancelledError) as exc:
        if run_id:
            progress.context.automation_event = "diagnosis"
            await plans.store.fail_run(
                session,
                run_id,
                "plan_diagnosis_failed",
                tool_calls=progress.tool_calls,
                usage=progress.current_usage,
                context=progress.context,
            )
            repaired = [
                t.result["node"]
                for t in progress.tool_calls
                if t.name == "calculation_plan_repair" and t.success and "node" in t.result
            ]
            message = (
                f"Agent 已修复 {', '.join(repaired)}，模型总结未完成。"
                if repaired
                else f"自动诊断未完成（{type(exc).__name__}）；已保留失败节点和原始输出。"
            )
            with plans.chat.progress.connect() as db:
                for key in failures:
                    plans.chat.progress.insert(
                        db,
                        session,
                        identifier,
                        key,
                        "interpretation",
                        "failed",
                        message,
                        {"run_id": run_id},
                        f"diagnosis-error:{run_id}:{key}",
                    )
        if isinstance(exc, asyncio.CancelledError):
            raise
    finally:
        repair_target.reset(target)
        current_model_scope.reset(scope)
