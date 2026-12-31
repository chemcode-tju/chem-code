"""Durable, user-approved DAGs composed by the conversation agent.

The platform persists graph state and Slurm receipts before progressing dependent steps.
Historical engine-specific plans are readable but cannot be executed.
"""

import asyncio
import contextlib
import json
import logging
from collections import Counter
from contextvars import Context
from functools import cached_property
from pathlib import Path
from uuid import UUID, uuid4

from chemistry_agent.agents.tools import Tool, ToolContext
from chemistry_agent.analysis.reporting import summarize_result
from chemistry_agent.compute.execution.slurm_bridge import SlurmBridge
from chemistry_agent.compute.modeling import execute_model
from chemistry_agent.compute.models import StructureInput
from chemistry_agent.compute.plans import revisions, slurm_steps
from chemistry_agent.compute.plans.files import stage_dependencies
from chemistry_agent.compute.plans.groups import display_nodes
from chemistry_agent.compute.plans.history import is_read_only, prior_attempts
from chemistry_agent.compute.plans.models import TERMINAL_STEP_STATES as TERMINAL
from chemistry_agent.compute.plans.models import (
    NodeRepair,
    PlanDraft,
    PlanExtension,
    PlanFigure,
    PlanProgram,
    PlanQuery,
    ProgramSource,
)
from chemistry_agent.compute.plans.repair import diagnose, eligible, replace_node
from chemistry_agent.compute.plans.stop import PlanStop, stop_plan
from chemistry_agent.compute.slurm.slurm_jobs import SlurmJobs
from chemistry_agent.compute.structures import extxyz_to_poscar
from chemistry_agent.core.errors import AgentError
from chemistry_agent.knowledge.memory.capture import safely_capture_plan
from chemistry_agent.monitoring.events import (
    task_state,
    utc_now,
)
from chemistry_agent.monitoring.monitor_policy import PLAN_SWEEP_SECONDS, Timing

logger = logging.getLogger(__name__)


def generated_files(directory: Path, aliases: set[str]) -> list[str]:
    """Expose generated artifacts, excluding staged inputs and interpreter bookkeeping."""
    excluded = {"inputs.json", "file_inputs.json", "model.py", "sandbox.sb", "execution.log"}
    excluded.update(f"{alias}.{suffix}" for alias in aliases for suffix in ("vasp", "extxyz"))
    files = []
    pending = [directory]
    while pending:
        for path in pending.pop().iterdir():
            relative = path.relative_to(directory)
            if (
                relative.parts[0] in aliases
                or relative.parts[0] in {"_dependency_cache", "_job_inputs"}
                or path.name in {"archive", ".mplconfig", ".cache", ".matplotlib"}
                or str(relative) in excluded
                or path.is_symlink()
            ):
                continue
            if path.is_dir():
                pending.append(path)
            elif path.is_file():
                files.append(str(relative))
    return sorted(files)


class CalculationPlans:
    def __init__(self, chat) -> None:
        self.chat = chat
        self.slurm = SlurmJobs(chat)
        self.timing = Timing()
        self.last_sweep: str | None = None
        from chemistry_agent.compute.execution.adapters.chat import ChatAgentAdapter
        from chemistry_agent.compute.execution.dispatch import SessionDispatcher

        self.dispatcher = SessionDispatcher(self)
        self.dispatcher.register("chat", ChatAgentAdapter(self))
        self.locks: dict[str, asyncio.Lock] = {}
        self.task: asyncio.Task | None = None
        self.summary_task: asyncio.Task | None = None
        self.summarizing = False
        self.slurm_bridge: SlurmBridge | None = None
        self.continuation_checks: set[tuple[str, str]] = set()
        self.desktop_wake = None
        self.projected: set[tuple[str, str, int, bool]] = set()
        self.store = None
        self.agent = self.provider = None
        self.stop_requests: set[tuple[str, str]] = set()
        self.repair_tasks: dict[tuple[str, str], asyncio.Task] = {}

    @cached_property
    def platform(self):
        from chemistry_agent.compute.execution.service import ComputationPlatform

        return ComputationPlatform(self)

    def lock(self, session: str, plan: str) -> asyncio.Lock:
        return self.locks.setdefault(f"{session}/{plan}", asyncio.Lock())

    def save(self, session: str, plan: dict) -> None:
        plan["updated_at"] = utc_now()
        self.chat.save(session, "plans", plan["id"], plan)

    @staticmethod
    def public(plan: dict) -> dict:
        # Execution snapshots are retained privately; effective inputs remain reviewable.
        return {key: value for key, value in plan.items() if key != "snapshots"} | {
            "nodes": display_nodes(plan),
            "read_only": is_read_only(plan),
        }

    def records(self, session: str) -> list[dict]:
        return [self.public(item) for item in self.chat.list_records(session, "plans")]

    @staticmethod
    def require_current_backend(plan: dict) -> None:
        if is_read_only(plan):
            raise AgentError(
                "legacy_backend_removed",
                "此历史方案为只读；请用 task/job 节点创建当前平台方案。",
                410,
            )

    async def draft(self, args: PlanDraft, context: ToolContext) -> dict:
        return await revisions.draft(self, args, context)

    async def extend(self, args: PlanExtension, context: ToolContext) -> dict:
        return await revisions.extend(self, args, context)

    async def repair_node(self, args: NodeRepair, context: ToolContext) -> dict:
        return await replace_node(self, args, context)

    async def compile_program(self, args: PlanProgram, context: ToolContext) -> dict:
        """Expand model-written loops locally so repeated branches do not consume context."""
        root = self.chat.directory(context.session_id, "plan_programs")
        directory = root / str(uuid4())
        directory.mkdir(mode=0o700)
        if args.previous_id:
            source = self.program_text(root, str(args.previous_id))
            (directory / "previous.py").write_text(source)
        (directory / "plan_writer.py").write_text(
            Path(__file__).with_name("plan_writer.py").read_text()
        )
        try:
            content = await execute_model(directory, args.code, output_format="json")
            plan = await self.draft(PlanDraft.model_validate_json(content), context)
        except AgentError as exc:
            raise AgentError(
                exc.code, f"program_id={directory.name}\n{exc.message}", exc.status_code
            ) from exc
        except ValueError as exc:
            from pydantic import ValidationError

            detail = (
                [
                    {"field": e["loc"], "reason": e["msg"]}
                    for e in exc.errors(include_input=False)[:8]
                ]
                if isinstance(exc, ValidationError)
                else str(exc)[:1000]
            )
            raise AgentError(
                "plan_program_invalid", f"program_id={directory.name}\n{detail}", 422
            ) from exc
        return {k: plan[k] for k in ("id", "title", "revision", "status", "max_parallel")} | {
            "nodes": len(plan["nodes"]),
            "calculations": sum(n["kind"] == "vasp" for n in plan["nodes"]),
        }

    @staticmethod
    def program_text(root: Path, identifier: str) -> str:
        path = root / str(UUID(identifier)) / "model.py"
        if (
            path.is_symlink()
            or not path.is_file()
            or not path.resolve().is_relative_to(root.resolve())
        ):
            raise AgentError("program_missing", "此对话中没有可读取的方案程序。", 404)
        return path.read_text()

    async def program_source(self, args: ProgramSource, context: ToolContext) -> dict:
        root = self.chat.directory(context.session_id, "plan_programs")
        if args.program_id is None:
            return {
                "program_ids": [
                    p.name
                    for p in sorted(root.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
                    if p.is_dir()
                ]
            }
        lines = self.program_text(root, str(args.program_id)).splitlines()
        first = args.first_line - 1
        return {
            "program_id": str(args.program_id),
            "total_lines": len(lines),
            "first_line": first + 1,
            "source": "\n".join(lines[first : first + args.lines])[:16000],
        }

    async def add_figure(self, args: PlanFigure, context: ToolContext) -> dict:
        return await revisions.add_figure(self, args, context)

    async def stop(self, args: PlanStop, context: ToolContext) -> dict:
        return await stop_plan(self, args, context)

    async def query(self, args: PlanQuery, context: ToolContext) -> dict:
        def summary(plan: dict) -> dict:
            return {
                key: plan[key] for key in ("id", "revision", "title", "status", "updated_at")
            } | {
                "node_count": len(plan["nodes"]),
                "states": dict(Counter(state["status"] for state in plan["runtime"].values())),
                "failed_nodes": [k for k, v in plan["runtime"].items() if v["status"] == "failed"],
            }

        if args.plan_id:
            plan = self.chat.load(context.session_id, "plans", str(args.plan_id))
            if args.node_id:
                node = next((n for n in display_nodes(plan) if n["id"] == args.node_id), None)
                if not node:
                    raise AgentError("missing_node", "此方案中没有指定节点。", 404)
                return {"node": node, "state": plan["runtime"][args.node_id]}
            if args.full or len(plan["nodes"]) <= 20:
                return self.public(plan)
            return summary(plan) | {"node_ids": [n["id"] for n in plan["nodes"]]}
        return {"plans": [summary(plan) for plan in self.records(context.session_id)]}

    async def confirm(self, session: str, identifier: str, revision: int) -> dict:
        async with self.lock(session, identifier):
            plan = self.chat.load(session, "plans", identifier)
            self.require_current_backend(plan)
            if plan["revision"] != revision:
                raise AgentError("plan_revision_conflict", "方案已更新，请查看新版后确认。", 409)
            if plan["status"] == "draft":
                plan.update(status="running", approved_at=utc_now(), approved_revision=revision)
                self.save(session, plan)
            return self.public(plan)

    async def control(self, session: str, identifier: str, action: str) -> dict:
        async with self.lock(session, identifier):
            plan = self.chat.load(session, "plans", identifier)
            self.require_current_backend(plan)
            if action == "rediagnose":
                if not plan.get("auto_queue") or plan["status"] not in {"failed", "running"}:
                    raise AgentError("plan_state_conflict", "仅可重新诊断自动方案的失败节点。", 409)
                if (session, identifier) in self.repair_tasks or self.dispatcher.tasks_for(
                    session, identifier
                ):
                    raise AgentError("session_busy", "已有故障诊断正在运行。", 409)
                for event in plan.get("job_events", {}).values():
                    if (
                        event["status"] in {"uncertain", "completed"}
                        and event["outcome"] == "failed"
                    ):
                        event["status"] = "pending"
                for state in plan["runtime"].values():
                    if state["status"] == "failed":
                        state.pop("diagnosis_started", None)
                self.save(session, plan)
                return self.public(plan)
            expected = "running" if action == "pause" else "paused"
            if plan["status"] != expected and not (
                action == "pause" and plan["status"] == "paused"
            ):
                raise AgentError("plan_state_conflict", "当前状态不能执行此操作。", 409)
            plan["status"] = "paused" if action == "pause" else "running"
            self.save(session, plan)
            result = self.public(plan)
        # Cancellation cleanup needs the plan lock too. Persist pause first, then
        # stop the in-flight interpreter outside the lock; scheduler jobs continue.
        if action == "pause":
            tasks = self.dispatcher.tasks_for(session, identifier)
            repair = self.repair_tasks.get((session, identifier))
            if repair:
                tasks.add(repair)
            tasks.discard(asyncio.current_task())
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
        return result

    def resolved_inputs(self, session: str, plan: dict, node: dict) -> dict:
        result = {}
        for alias, ref in node["inputs"].items():
            if ref["structure_id"]:
                result[alias] = {"structure_id": ref["structure_id"]}
            else:
                upstream = plan["runtime"][ref["node"]]
                if upstream["status"] != "completed":
                    raise AgentError("dependency_pending", "上游步骤尚未完成。", 409)
                output = upstream.get("outputs", {})
                key = "structure_id" if ref["output"] == "structure" else "result"
                if key not in output:
                    raise AgentError("plan_output_missing", f"上游 {ref['node']} 缺少 {key}。", 422)
                result[alias] = {key: output[key]}
        return result

    async def run_code(self, session: str, plan: dict, node: dict, state: dict) -> dict:
        from chemistry_agent.conversations.calculations import ImportInput

        directory = self.chat.directory(session, "plan_runs") / plan["id"] / node["id"]
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        output = directory / ("structure.vasp" if node["kind"] == "model" else "result.json")
        output.unlink(missing_ok=True)
        inputs = self.resolved_inputs(session, plan, node)
        await stage_dependencies(self, session, plan, node, directory)
        for alias, value in inputs.items():
            if "structure_id" in value:
                data = self.chat.load(session, "structures", value["structure_id"])
                poscar = await asyncio.to_thread(extxyz_to_poscar, data["extxyz"])
                (directory / f"{alias}.vasp").write_text(poscar)
                (directory / f"{alias}.extxyz").write_text(data["extxyz"])
                value["file"] = f"{alias}.vasp"
            elif node.get("result_files") and value.get("result", {}).get("job_id"):
                job_id = value["result"]["job_id"]
                await self.chat.require_session_job(session, job_id)
                staged = await self.chat.service.call(
                    "stage_files",
                    {
                        "job_id": job_id,
                        "files": node["result_files"],
                        "source": node.get("file_source", "retrieved"),
                        "directory": str(directory / alias),
                    },
                )
                value["files"] = {
                    name: str(Path(path).relative_to(directory))
                    for name, path in staged["files"].items()
                }
        (directory / "inputs.json").write_text(json.dumps(inputs, ensure_ascii=False))
        # A model may call its input alias "structure" and read/write structure.vasp.
        # Preserve that input, but don't mistake an untouched input for a generated output.
        input_version = output.stat().st_mtime_ns if output.exists() else None
        async with self.chat.model_lock:
            content = await execute_model(
                directory, node["code"], output_format="vasp" if node["kind"] == "model" else "json"
            )
        if input_version is not None and output.stat().st_mtime_ns == input_version:
            raise AgentError("model_output_missing", "建模代码未写出新结构。", 422)
        if node["kind"] == "model":
            imported = await self.chat.import_structure(
                ImportInput(
                    name=node["title"], structure=StructureInput(format="vasp", content=content)
                ),
                ToolContext(session, plan["id"]),
            )
            return {
                "structure_id": imported["id"],
                "result": self.chat.structure_summary(imported),
                "files": generated_files(directory, set(inputs)),
            }
        result = json.loads(
            content,
            parse_constant=lambda value: (_ for _ in ()).throw(
                ValueError(f"分析结果不能含 {value}")
            ),
        )
        if not isinstance(result, dict):
            raise AgentError("invalid_analysis", "分析代码须写出 JSON 对象 result.json。", 422)
        if result.get("passed") is False:
            raise AgentError(
                "analysis_gate_failed",
                str(result.get("reason") or result.get("error") or "分析检查未通过。"),
                422,
            )
        files = generated_files(directory, set(inputs))
        if node["id"] in plan.get("figure_nodes", []) and not any(
            name.lower().endswith((".png", ".svg", ".jpg", ".jpeg", ".webp")) for name in files
        ):
            raise AgentError("missing_figure", "绘图代码未生成图像，请使用 savefig 保存图片。", 422)
        return {"result": result, "files": files}

    async def start_job(self, session: str, plan: dict, node: dict, state: dict) -> None:
        return await slurm_steps.start_job(self, session, plan, node, state)

    @staticmethod
    def generic_snapshot(record: dict) -> dict:
        return slurm_steps.generic_snapshot(record)

    async def inspect_job(self, session: str, plan: dict, node: dict, state: dict) -> None:
        return await slurm_steps.inspect_job(self, session, plan, node, state)

    async def check_neb(self, record: dict) -> dict:
        return await slurm_steps.check_neb(self, record)

    @staticmethod
    def step_status(state: dict) -> str:
        if state["status"] == "running" and state.get("job"):
            return task_state(state["job"])[0]
        if state["status"] == "failed" and state.get("job", {}).get("science"):
            return state["job"]["science"]["status"]
        return state["status"]

    def record_steps(self, session: str, plan: dict, nodes: list[dict]) -> None:
        """Project saved checkpoints, including pre-restart attempts, without waking a model."""
        with self.chat.progress.connect() as db:
            for node in nodes:
                state = plan["runtime"][node["id"]]
                for attempt, saved in enumerate([*prior_attempts(state), state]):
                    job = saved.get("job") or {}
                    status = self.step_status(saved)
                    if status == "pending" and plan["status"] != "stopped":
                        continue
                    detail = {
                        "attempt": attempt,
                        "node_kind": node["kind"],
                        "completed_at": saved.get("completed_at"),
                        "job_id": job.get("id"),
                        "pk": job.get("pk"),
                        "scheduler_job_id": job.get("scheduler_job_id"),
                        "error": saved.get("error"),
                        "structure_id": (saved.get("outputs") or {}).get("structure_id"),
                    }
                    key = f"step:{node['id']}:{attempt}:{status}"
                    self.chat.progress.insert(
                        db,
                        session,
                        plan["id"],
                        node["id"],
                        "step",
                        status,
                        node["title"],
                        detail,
                        key,
                    )

    async def tick_plan(self, session: str, identifier: str) -> None:
        async with self.lock(session, identifier):
            plan = self.chat.load(session, "plans", identifier)
            if is_read_only(plan):
                return  # Historical engine plans remain readable; do not advance or resubmit them.
            stopped = plan["status"] in {"stopping", "stopped"}
            projection_key = (session, identifier, plan["revision"], plan["status"] == "stopped")
            if projection_key not in self.projected:
                self.record_steps(session, plan, plan["nodes"])
                self.projected.add(projection_key)
            if stopped:
                await safely_capture_plan(self.store, session, plan)
                return
            if plan["status"] in {"running", "paused"}:
                for node in plan["nodes"]:
                    if (session, identifier) in self.stop_requests:
                        return
                    state = plan["runtime"][node["id"]]
                    before = (state["status"], self.step_status(state))
                    try:
                        if state.get("generic_job_id") and state["status"] == "running":
                            hint = (session, state["generic_job_id"])
                            if hint in self.continuation_checks:
                                self.continuation_checks.discard(hint)
                                state.pop("polled_at", None)
                            if self.slurm_bridge and state.get("polled_at"):
                                await self.slurm_bridge.expedite_inspection(state)
                            await self.inspect_job(session, plan, node, state)
                        if state["status"] in TERMINAL or plan["status"] == "paused":
                            continue
                        dependencies = [
                            plan["runtime"][dep]["status"] for dep in node["depends_on"]
                        ]
                        if any(status in {"failed", "blocked"} for status in dependencies):
                            state.update(status="blocked", error="上游步骤失败，未执行。")
                            continue
                        if not all(status == "completed" for status in dependencies):
                            continue
                        if node.get("executor") == "agent" or node["kind"] == "task":
                            continue  # Readiness becomes an event; only the agent owns execution.
                        if state.get("job_id") or (
                            state.get("generic_job_id") and state["status"] == "running"
                        ):
                            continue
                        active = sum(
                            bool(s.get("job_id") or s.get("generic_job_id"))
                            and s["status"] == "running"
                            for s in plan["runtime"].values()
                        )
                        if (
                            node["kind"] == "job"
                            and plan.get("max_parallel")
                            and active >= plan["max_parallel"]
                        ):
                            continue
                        state.update(
                            status="preparing", started_at=state.get("started_at", utc_now())
                        )
                        self.save(session, plan)
                        if node["kind"] == "job":
                            await self.start_job(session, plan, node, state)
                        else:
                            outputs = await self.run_code(session, plan, node, state)
                            state.update(
                                status="completed", outputs=outputs, completed_at=utc_now()
                            )
                        state.pop("sync_error", None)
                    except AgentError as exc:
                        # Query/network outages are not calculation failures. Keep tracking the job.
                        if (
                            state.get("job_id") or state.get("generic_job_id")
                        ) and exc.status_code >= 500:
                            state["sync_error"] = exc.message
                        else:
                            state.update(status="failed", error=exc.message, error_code=exc.code)
                    except (ValueError, OSError) as exc:
                        state.update(status="failed", error=str(exc))
                    finally:
                        if (state["status"], self.step_status(state)) != before:
                            self.save(session, plan)
                            self.record_steps(session, plan, [node])
                    # The graph-level checkpoint below also retains unchanged-phase job snapshots.
                states = [
                    plan["runtime"][n["id"]]["status"]
                    for n in plan["nodes"]
                    if not n.get("parent_task")
                ]
                if all(status in TERMINAL for status in states):
                    plan["status"] = (
                        "completed" if all(s == "completed" for s in states) else "failed"
                    )
                    plan["completed_at"] = utc_now()
                self.save(session, plan)
            await safely_capture_plan(self.store, session, plan)
            if (
                plan["status"] in {"completed", "failed"}
                and not plan.get("reported")
                and not (plan.get("auto_queue") and self.agent and eligible(plan))
                and (session, identifier) not in self.repair_tasks
                and self.store
            ):
                labels = {"completed": "已完成", "failed": "失败", "blocked": "上游失败，未执行"}
                rows = []
                for node in plan["nodes"]:
                    if (session, identifier) in self.stop_requests:
                        return
                    state = plan["runtime"][node["id"]]
                    owner_node = node.get("parent_task") or node["id"]
                    assigned = owner_node in plan.get("task_agents", {})
                    reason = f" · {state['error']}" if state.get("error") and not assigned else ""
                    rows.append(f"- {node['title']}：{labels[state['status']]}{reason}")
                summaries = [
                    json.dumps(
                        plan["runtime"][node["id"]].get("outputs", {}).get("result"),
                        ensure_ascii=False,
                    )[:4000]
                    for node in plan["nodes"]
                    if node["kind"] == "analysis"
                    and plan["runtime"][node["id"]]["status"] == "completed"
                ]
                title = "完成" if plan["status"] == "completed" else "有步骤失败"
                answer = f"方案「{plan['title']}」{title}。\n\n"
                answer += "\n".join(rows) + (
                    "\n\n分析结果：\n" + "\n".join(summaries) if summaries else ""
                )
                if await self.store.append_task_report(
                    session, f"plan:{identifier}:{plan['revision']}", answer
                ):
                    with self.chat.progress.connect() as db:
                        self.chat.progress.insert(
                            db,
                            session,
                            identifier,
                            None,
                            "plan",
                            plan["status"],
                            f"方案「{plan['title']}」{title}",
                            {
                                "revision": plan["revision"],
                                "chat_event": f"plan:{identifier}:{plan['revision']}",
                            },
                            f"final:{plan['revision']}",
                        )
                    plan["reported"] = True
                    self.save(session, plan)

            from chemistry_agent.monitoring.job_events import record_events
            from chemistry_agent.monitoring.wait_ledger import WaitLedger

            record_events(plan)
            self.save(session, plan)
            key = (session, identifier)
            if self.store:
                ledger = WaitLedger(self.store)
                await ledger.probe_files(self, session, plan)
                await ledger.observe(session, plan)
            await self.dispatcher.offer(session, plan)
            if (
                self.agent
                and plan.get("auto_queue")
                and plan["status"] != "paused"
                and eligible(plan)
                and key not in self.repair_tasks
            ):
                # No checkpoint or temporary grant from the trigger belongs to diagnosis.
                task = asyncio.create_task(diagnose(self, session, identifier), context=Context())
                self.repair_tasks[key] = task
                task.add_done_callback(lambda _: self.repair_tasks.pop(key, None))

    async def watch(self) -> None:
        while True:
            for path in self.chat.root.glob("*/plans/*.json"):
                if self.desktop_wake and not self.desktop_wake.allows(path.parent.parent.name):
                    continue
                try:
                    await self.tick_plan(str(UUID(path.parent.parent.name)), str(UUID(path.stem)))
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.exception("Plan scheduling delayed")
            self.last_sweep = utc_now()
            await asyncio.sleep(PLAN_SWEEP_SECONDS)

    async def interpret_next_step(self) -> bool:
        progress = self.chat.progress
        item = progress.claim_summary()
        if item is None:
            return False
        plan = self.chat.load(item["session_id"], "plans", item["plan_id"])
        if plan["status"] in {"stopped", "stopping"}:
            progress.finish_summary(item, "skipped", "方案已停止，跳过待处理解读。")
            return True
        self.summarizing = True
        try:
            status, answer = await summarize_result(
                self.provider, self.store, item["session_id"], item["evidence"]
            )
        finally:
            self.summarizing = False
        progress.finish_summary(item, status, answer)
        return True

    async def watch_summaries(self) -> None:
        """Drain outstanding interpretations from prior releases, then retire the reader."""
        while True:
            try:
                if not await asyncio.to_thread(self.chat.progress.has_pending_summaries):
                    return
                if self.desktop_wake and self.desktop_wake.background:
                    await asyncio.sleep(5)
                    continue
                if await self.interpret_next_step():
                    continue
            except Exception:
                logger.exception("Step interpretation delayed")
            await asyncio.sleep(5)

    def start(self, store, agent=None, provider=None) -> None:
        self.store, self.agent, self.provider = store, agent, provider
        settings = self.chat.service.settings
        if settings.slurm_bridge_url:
            self.slurm_bridge = SlurmBridge(settings, store)
            self.slurm_bridge.start()
        self.task = asyncio.create_task(self.watch())
        self.dispatcher.start()
        if provider is not None and store is not None:
            self.summary_task = asyncio.create_task(self.watch_summaries())

    async def close(self) -> None:
        if self.slurm_bridge:
            await self.slurm_bridge.close()
            self.slurm_bridge = None
        if self.task:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
        if self.summary_task:
            self.summary_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.summary_task
        await self.dispatcher.close()
        for task in self.repair_tasks.values():
            task.cancel()
        await asyncio.gather(*self.repair_tasks.values(), return_exceptions=True)

    def tools(self) -> list[Tool]:
        from chemistry_agent.compute.plans.tools import tools

        return tools(self)
