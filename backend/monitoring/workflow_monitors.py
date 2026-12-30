"""Read compact monitor projections from the platform's existing plan files and wait ledger."""

import asyncio
import json
from pathlib import Path
from uuid import UUID

from chemistry_agent.compute.execution.plan_index import read_plans
from chemistry_agent.storage.store import Store


def project_plan(plan: dict) -> dict:
    """Limit the monitor API to its public fields."""
    nodes = []
    for node in plan["nodes"]:
        runtime = plan.get("runtime", {}).get(node["id"], {})
        job = runtime.get("job") or {}
        nodes.append(
            {
                "id": node["id"],
                "title": node.get("title") or node["id"],
                "status": runtime.get("status"),
                "scheduler_state": job.get("scheduler_state"),
                "scheduler_job_id": job.get("scheduler_job_id"),
                "host": node.get("host"),
                "monitor_host": runtime.get("monitor_host"),
                "checked_at": job.get("checked_at"),
                "polled_at": runtime.get("polled_at"),
            }
        )
    return {
        "id": plan["id"],
        "session_id": plan["session_id"],
        "session_title": plan["session_title"],
        "waits": [],
        "deliveries": {},
        "title": plan.get("title") or plan["id"],
        "status": plan["status"],
        "updated_at": plan.get("updated_at") or plan.get("created_at") or "",
        "nodes": nodes,
    }


async def workflows(store: Store, root: Path, session: UUID | None) -> dict:
    scope = str(session) if session else None
    async with store.lock:
        async with store.db.execute(
            "SELECT id,title FROM sessions WHERE owner_id IS NULL "
            "AND id NOT IN (SELECT session_id FROM task_agent_sessions) AND (? IS NULL OR id=?)",
            (scope, scope),
        ) as cursor:
            sessions = dict(await cursor.fetchall())
        async with store.db.execute(
            "SELECT w.session_id,w.plan_id,w.spec,w.status,w.checked_at,w.error,"
            "e.status AS delivery FROM agent_waits w "
            "JOIN sessions s ON w.session_id=s.id LEFT JOIN agent_events e ON e.id=w.event_id "
            "WHERE s.owner_id IS NULL AND (? IS NULL OR w.session_id=?) ORDER BY w.created_at DESC",
            (scope, scope),
        ) as cursor:
            waits = await cursor.fetchall()
        async with store.db.execute(
            "SELECT e.session_id,e.plan_id,e.status,count(*) AS count FROM agent_events e "
            "JOIN sessions s ON e.session_id=s.id WHERE s.owner_id IS NULL "
            "AND (? IS NULL OR e.session_id=?) GROUP BY e.session_id,e.plan_id,e.status",
            (scope, scope),
        ) as cursor:
            deliveries = await cursor.fetchall()
    plans, unreadable = await asyncio.to_thread(read_plans, root, sessions)
    records = [project_plan(plan) for plan in plans]
    by_plan = {(record["session_id"], record["id"]): record for record in records}
    for wait in waits:
        record = by_plan.get((wait["session_id"], wait["plan_id"]))
        if record:
            spec = json.loads(wait["spec"])
            record["waits"].append(
                {
                    "key": spec["key"],
                    "instruction": spec["instruction"],
                    "condition": spec["condition"],
                    "poll_seconds": spec.get("poll_seconds", 30),
                    "checked_at": wait["checked_at"],
                    "check_failed": bool(wait["error"]),
                    "status": wait["status"],
                    "delivery": wait["delivery"],
                }
            )
    for delivery in deliveries:
        record = by_plan.get((delivery["session_id"], delivery["plan_id"]))
        if record:
            record["deliveries"][delivery["status"]] = delivery["count"]
    return {"plans": records, "unreadable": unreadable}
