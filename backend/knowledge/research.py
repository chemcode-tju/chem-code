"""Read-only cross-session index of research steps, scheduler records and file versions."""

import asyncio
from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Query, Request

from chemistry_agent.compute.execution.plan_index import (
    finite,
    load_indexed_plan,
    plan_view_path,
    read_plans,
)
from chemistry_agent.compute.routes import local_service
from chemistry_agent.compute.slurm.slurm_remote import ionic_energy_points, scientific_snapshot
from chemistry_agent.core.errors import AgentError
from chemistry_agent.storage.store import Store

router = APIRouter(tags=["research"])

# Keep the owner predicate on the session even when the project is missing or was removed.
_SCOPE = """
    FROM sessions s
    LEFT JOIN project_sessions ps ON ps.session_id=s.id
    LEFT JOIN projects p ON p.id=ps.project_id AND p.owner_id IS s.owner_id
"""
_VISIBLE = """
    WHERE s.owner_id IS ? AND NOT EXISTS (
        SELECT 1 FROM task_agent_sessions t WHERE t.session_id=s.id
    ) AND (?='' OR p.id=?)
"""
_SESSION = """
    s.id AS session, COALESCE(s.summary_title, s.title) AS session_title,
    p.name AS project, s.updated_at
"""


_ACTIVE = {"running", "queued", "submitted", "preparing"}
_REVIEW = {"failed", "blocked", "needs_review", "paused", "unconverged", "submission_rejected"}


def project_step(node: dict, runtime: dict) -> dict:
    state = runtime.get(node["id"]) or {}
    job = state.get("job") or {}
    owner = node.get("parent_task")
    job_id = state.get("generic_job_id") or job.get("id")
    parent = runtime.get(owner, {})
    accepted = job_id in (parent.get("accepted_jobs") or []) if owner and job_id else None
    return {
        "node": node["id"],
        "title": node.get("title") or node["id"],
        "kind": node.get("kind"),
        "parent": owner,
        "accepted": accepted,
        "historical": bool(owner and parent.get("status") == "completed" and not accepted),
        "status": state.get("status"),
        "host": node["host"],
        "job_id": job_id,
        "scheduler_id": job.get("scheduler_job_id"),
        "scheduler": job.get("scheduler_state"),
        "paused": bool(job.get("paused")),
        "evidence": state["evidence"],
    }


def step_page(
    root: Path, sessions: list[dict], query: str, state: str, offset: int, limit: int
) -> dict:
    by_id = {row["session"]: row for row in sessions}
    plans, unreadable = read_plans(
        root, {sid: row["session_title"] for sid, row in by_id.items()}, include_history=True
    )
    tokens = [
        token.removeprefix("#") if token.startswith("#") and token[1:].isdigit() else token
        for token in query.casefold().split()
    ]
    items = []
    counts = {"all": 0, "review": 0, "active": 0, "completed": 0}
    total = 0
    for plan in plans:
        session = by_id[plan["session_id"]]
        context = [session["project"], session["session_title"], plan["title"]]
        for source in plan["nodes"]:
            node = project_step(source, plan["runtime"])
            if tokens:
                fields = [
                    *context,
                    node["title"],
                    node["node"],
                    node["host"],
                    node["kind"],
                    node["job_id"],
                    node["scheduler_id"],
                ]
                content = " ".join(str(field) for field in fields if field is not None).casefold()
                if not all(token in content for token in tokens):
                    continue
            status = node["status"]
            science = node["evidence"]
            actionable = not plan.get("imported") and not node["historical"]
            review = actionable and (
                status in _REVIEW
                or node["paused"]
                or science.get("neb_status") in {"needs_review", "unconverged"}
                or science.get("electronic") is False
                or science.get("ionic") is False
            )
            matches = {
                "all": True,
                "active": status in _ACTIVE and actionable and not node["paused"],
                "completed": status == "completed" and not node["historical"],
                "review": review,
            }
            for name, match in matches.items():
                counts[name] += int(match)
            if not matches[state]:
                continue
            if offset <= total < offset + limit:
                items.append(
                    {
                        **session,
                        "imported": bool(plan.get("imported")),
                        **node,
                        "plan": plan["id"],
                        "plan_title": plan["title"],
                        "revision": plan["revision"],
                        "updated_at": plan["updated_at"],
                        "plan_status": plan["status"],
                    }
                )
            total += 1
    return {
        "items": items,
        "counts": counts,
        "more": total > offset + limit,
        "unreadable": unreadable,
    }


async def search_rows(
    store: Store,
    owner: str | None,
    project: str,
    category: str,
    query: str,
    offset: int,
    limit: int,
    session: UUID | None = None,
) -> list[dict]:
    """Page file versions in SQLite without loading excerpts, blobs or message history."""
    columns, joins, where = _SESSION, _SCOPE, _VISIBLE
    order = "s.updated_at DESC, s.id"
    values = [owner, project, project]
    if session:
        where += " AND s.id=?"
        values.append(str(session))
    if category != "steps":
        content = "COALESCE(s.summary_title,s.title) || ' ' || COALESCE(p.name,'')"
        if category == "files":
            columns += ", w.file_id, a.name, w.path, w.size, w.modified_ns, w.run_id"
            joins += """
                JOIN workspace_outputs w ON w.session_id=s.id
                JOIN attachments a ON a.id=w.file_id AND a.owner_id IS s.owner_id
            """
            where += """
                AND NOT EXISTS (SELECT 1 FROM workspace_output_exclusions e
                                WHERE e.file_id=w.file_id)
            """
            order = "w.modified_ns DESC, w.rowid DESC"
            content += " || ' ' || w.path || ' ' || a.name"
        for token in query.split():
            where += f" AND instr(lower({content}),lower(?))>0"
            values.append(token)
        order += " LIMIT ? OFFSET ?"
        values.extend([limit + 1, offset])
    async with (
        store.lock,
        store.db.execute(f"SELECT {columns} {joins} {where} ORDER BY {order}", values) as cursor,
    ):
        return [dict(row) for row in await cursor.fetchall()]


def local_evidence(directory: Path) -> dict:
    """Summarize complete records of one retrieved attempt without a remote fallback."""
    snapshot = scientific_snapshot(directory)
    monitor = snapshot.get("monitor", {})
    if monitor.get("kind") == "md":
        points = monitor.get("md_points")
        if not points:
            return {}
        last = points[-1]
        values = {"md_step": last["step"], "time_ps": last.get("time_ps")}
        if monitor.get("temperature_unit") == "K":
            values["temperature_k"] = last.get("temperature")
        if monitor.get("engine") == "VASP" and monitor.get("energy_unit") == "eV":
            values["energy_ev"] = last.get("energy")
        return {key: value for key, value in values.items() if finite(value) is not None}

    values = {}
    energies = ionic_energy_points(snapshot.get("contents", {}).get("OSZICAR", ""))
    forces = monitor.get("force_points", [])
    if energies:
        values["ionic_step"], values["energy_ev"] = energies[-1]
    if forces and (not energies or forces[-1][0] == values["ionic_step"]):
        step, force = forces[-1]
        key = {"free_atoms": "free_force", "all_atoms": "all_force"}.get(monitor["force_basis"])
        if key:
            values.update({"ionic_step": step, key: force})
    # A missing termination marker in a truncated log does not prove nonconvergence.
    if monitor.get("ionic_converged") and monitor.get("nsw", 1) > 0:
        values["ionic"] = True
    return values


@router.get("/api/research/evidence")
async def attempt_evidence(
    request: Request,
    session: UUID,
    plan: UUID,
    job: UUID,
    node: str = Query(pattern=r"^[a-z][a-z0-9_]{0,63}$"),
) -> dict:
    local_service(request)
    app = request.app.state
    visible = await search_rows(app.store, request.state.user_id, "", "steps", "", 0, 1, session)
    if not visible or not app.settings.automation_enabled:
        raise AgentError("step_not_found", "此方案没有该步骤。", 404)
    chat = app.calculation_chat
    path = plan_view_path(chat.root, str(session), str(plan))
    try:
        record = await asyncio.to_thread(load_indexed_plan, path)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise AgentError("step_not_found", "此方案没有该步骤。", 404) from exc
    if not record or record["id"] != str(plan):
        raise AgentError("step_not_found", "此方案没有该步骤。", 404)
    state = record["runtime"].get(node, {})
    if state.get("generic_job_id") != str(job):
        raise AgentError("step_job_mismatch", "此作业不属于当前步骤。", 404)
    root = chat.root / str(session) / "plan_runs" / str(plan) / node / "attempts" / str(job)
    if root.resolve() != chat.root.resolve() / root.relative_to(chat.root) or not root.is_dir():
        return {"evidence": {}}
    try:
        data = await asyncio.to_thread(local_evidence, root)
    except (ValueError, OSError, OverflowError) as exc:
        raise AgentError("unreadable_results", "无法读取已取回的计算记录。", 422) from exc
    return {"evidence": data}


@router.get("/api/research")
async def research(
    request: Request,
    category: Literal["sessions", "files", "steps", "auto"] = "auto",
    session: UUID | None = None,
    q: str = Query("", max_length=120),
    project: str = Query("", max_length=64),
    state: Literal["all", "active", "review", "completed"] = "all",
    offset: int = Query(0, ge=0),
    limit: int = Query(40, ge=1, le=100),
) -> dict:
    app = request.app.state
    available = app.settings.automation_enabled and not app.settings.auth_enabled
    if available:
        try:
            local_service(request)
        except AgentError:
            available = False
    if category == "auto":
        category = "steps" if available else "sessions"
    if category == "steps" and not available:
        raise AgentError("automation_local_only", "当前工作区无法访问本机计算方案。", 403)
    rows = await search_rows(
        app.store, request.state.user_id, project, category, q, offset, limit, session
    )
    if category == "steps":
        result = await asyncio.to_thread(
            step_page, app.calculation_chat.root, rows, q, state, offset, limit
        )
    else:
        result = {"items": rows[:limit], "more": len(rows) > limit}
    return {**result, "category": category, "steps_available": available}
