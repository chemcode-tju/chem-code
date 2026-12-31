"""Stage a plan step, reconcile Slurm receipts and evaluate its required outputs."""

import json
from datetime import UTC
from typing import TYPE_CHECKING
from uuid import uuid4

from chemistry_agent.analysis.result_defaults import display_source
from chemistry_agent.compute.job_models import JobSettings
from chemistry_agent.compute.plans.files import stage_dependencies
from chemistry_agent.core.errors import AgentError
from chemistry_agent.monitoring.events import (
    utc_now,
)

if TYPE_CHECKING:
    from chemistry_agent.compute.plans.service import CalculationPlans


async def start_job(
    plans: "CalculationPlans", session: str, plan: dict, node: dict, state: dict
) -> None:
    if node["job"].get("adopted"):
        raise AgentError("adopted_not_submittable", "接管节点只监控已有作业，不重新提交。", 409)
    identifier = state.setdefault("generic_job_id", str(uuid4()))
    plans.save(session, plan)
    directory = plans.chat.directory(session, "plan_runs") / plan["id"] / node["id"]
    # A fresh per-attempt input tree prevents an old restart/output becoming a new input.
    inputs_dir = directory / "_job_inputs" / identifier
    receipt = plans.chat.directory(session, "slurm_jobs") / f"{identifier}.json"
    settings = JobSettings.model_validate(node["job"])
    if not receipt.exists():
        inputs_dir.mkdir(parents=True, exist_ok=True)
        await stage_dependencies(
            plans,
            session,
            plan,
            node,
            inputs_dir,
            remote_destination={
                "host": settings.host,
                "remote_directory": settings.workdir.rstrip("/") + "/" + identifier,
            },
        )
        resolved = plans.resolved_inputs(session, plan, node)
        for alias, value in resolved.items():
            if "structure_id" in value:
                structure = plans.chat.load(session, "structures", value["structure_id"])
                (inputs_dir / f"{alias}.extxyz").write_text(structure["extxyz"])
                value["file"] = f"{alias}.extxyz"
        for name, text in settings.files.items():
            path = inputs_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        (inputs_dir / "inputs.json").write_text(json.dumps(resolved, ensure_ascii=False))
    record = await plans.slurm.submit(session, identifier, settings, inputs_dir)
    if node.get("parent_task"):
        target = plan["runtime"][node["parent_task"]]
        if identifier not in target.setdefault("jobs", []):
            target["jobs"].append(identifier)
        target["status"] = "running"
        record.update(step_id=node["parent_task"], plan_id=plan["id"], node_id=node["id"])
        plans.slurm.save(session, record)
    state.update(status="running", job=plans.generic_snapshot(record))
    plans.save(session, plan)
    await plans.platform.results.ensure_job(
        session,
        plan["id"],
        node["id"],
        identifier,
        settings.results,
        node.get("parent_task"),
    )
    if record["status"] == "rejected":
        raise AgentError("job_rejected", record.get("error", "Slurm 拒绝提交。"), 422)


def generic_snapshot(record: dict) -> dict:
    status = record.get("scheduler_state", "").lower()
    return {
        **record,
        "backend": "slurm",
        "process_state": "finished" if record.get("terminal") else "waiting",
        "scheduler_state": status,
        "submission_state": "rejected_by_scheduler"
        if record["status"] == "quota_wait"
        else "accepted_by_scheduler"
        if record.get("scheduler_job_id")
        else "not_submitted",
        "paused": record["status"] == "quota_wait",
        "process_status": record.get("error"),
        "pk": None,
    }


async def inspect_job(
    plans: "CalculationPlans", session: str, plan: dict, node: dict, state: dict
) -> None:
    from datetime import datetime

    checked = state.get("polled_at")
    if (
        checked
        and (datetime.now(UTC) - datetime.fromisoformat(checked)).total_seconds()
        < plans.timing.job_seconds
    ):
        return
    state["polled_at"] = utc_now()
    record = await plans.slurm.inspect(session, state["generic_job_id"], release_waiter=True)
    state["job"] = plans.generic_snapshot(record)
    if record["status"] == "rejected":
        raise AgentError("job_rejected", record.get("error", "Slurm 拒绝提交。"), 422)
    if not record.get("terminal"):
        return
    directory = plans.chat.directory(session, "plan_runs") / plan["id"] / node["id"]
    # Retrieval failures keep the node tracked, and never resubmit the calculation.
    files = await plans.slurm.retrieve(record, directory / "attempts" / record["id"])
    files["files"] = [f"attempts/{record['id']}/{name}" for name in files["files"]]
    state["outputs"] = {
        **files,
        "result": {
            "job_id": record["id"],
            "backend": "slurm",
            "scheduler_job_id": record.get("scheduler_job_id"),
            "scheduler_state": record.get("scheduler_state"),
            "exit_code": record.get("exit_code"),
            "script_exit_code": record.get("script_exit_code"),
        },
    }
    state["completed_at"] = record["completed_at"]
    if not record.get("finished_ok") or files["missing_outputs"]:
        raise AgentError(
            "job_failed",
            "作业结束："
            + str(record.get("scheduler_state"))
            + "；缺失输出："
            + ", ".join(files["missing_outputs"]),
            422,
        )
    if record["settings"].get("neb_force_target") is not None:
        science = await plans.check_neb(record)
        record["science"] = science
        plans.slurm.save(session, record)
        state["job"]["science"] = science
        state["outputs"]["result"]["science"] = science
        if science["status"] != "passed":
            raise AgentError(
                "neb_" + science["status"],
                "NEB 投影力未达到验收阈值。"
                if science["status"] == "unconverged"
                else "NEB 最终路径证据不完整，无法验收。",
                422,
            )
    state.update(status="completed")


async def check_neb(plans: "CalculationPlans", record: dict) -> dict:
    """Use the approved force target and the completed job's path snapshots."""
    from chemistry_agent.compute.execution.results import ResultSource

    settings = record["settings"]
    target = settings["neb_force_target"]
    source = ResultSource.model_validate(
        display_source(settings["results"]) | {"force_target": target}
    )
    science = {"kind": "neb", "status": "needs_review", "target": target}
    try:
        data = await plans.slurm.remote(
            record, "result_snapshot", source=source.model_dump(mode="json"), file=None
        )
    except (FileNotFoundError, ValueError):
        return science
    except AgentError as exc:
        if exc.status_code >= 500:
            raise
        return science
    snapshots = data.get("snapshots", [])
    if data.get("kind") != "neb" or not snapshots or data.get("skipped"):
        return science
    latest = snapshots[-1]
    force = latest.get("force")
    if len(latest.get("images", [])) < 3 or force is None:
        return science
    return science | {
        "status": "unconverged" if force > target else "passed",
        "force": force,
        "step": latest["step"],
        "source": latest["source"],
    }
