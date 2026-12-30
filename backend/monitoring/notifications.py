"""Project durable workflow milestones into the local inbox, without running a monitor."""

import asyncio
import json
from datetime import UTC, datetime

from chemistry_agent.compute.progress import ProgressStore
from chemistry_agent.storage.store import Store

# Keep the original event identity. Polling, summary generation and model turns are not notices.
ELIGIBLE = """
    p.session_id IN (SELECT value FROM json_each(?))
    AND p.kind IN ('step','plan')
    AND p.status IN ('completed','failed','blocked','unconverged','needs_review',
                     'submission_rejected','uncertain','stopped','cancelled')
"""


async def local_sessions(store: Store) -> dict[str, str]:
    """Deleted, authenticated and private child conversations must not leak via old progress."""
    async with (
        store.lock,
        store.db.execute(
            "SELECT id,COALESCE(summary_title,title) FROM sessions WHERE owner_id IS NULL "
            "AND id NOT IN (SELECT session_id FROM task_agent_sessions)"
        ) as cursor,
    ):
        return dict(await cursor.fetchall())


def inbox(
    progress: ProgressStore, sessions: dict[str, str], limit: int, only_unread: bool, summary: bool
) -> dict:
    scope = json.dumps(list(sessions))
    join = "FROM progress p LEFT JOIN progress_reads r ON r.seq=p.seq WHERE " + ELIGIBLE
    with progress.connect() as db:
        db.execute("BEGIN")
        if summary:
            unread = db.execute(
                "SELECT COUNT(*) " + join + " AND r.seq IS NULL", (scope,)
            ).fetchone()[0]
            return {"unread": unread}
        events = []
        totals = {}
        counts = db.execute(
            "SELECT COUNT(*) FILTER (WHERE r.seq IS NULL), COALESCE(MAX(p.seq),0) " + join,
            (scope,),
        ).fetchone()
        if only_unread:
            join += " AND r.seq IS NULL"
        for group, comparison in (("exception", "!="), ("normal", "=")):
            where = join + f" AND p.status {comparison} 'completed'"
            totals[group] = db.execute("SELECT COUNT(*) " + where, (scope,)).fetchone()[0]
            rows = db.execute(
                "SELECT p.seq,p.session_id,p.plan_id,p.node_id,p.kind source,p.status kind,"
                "p.message title,p.created_at,p.detail,r.read_at "
                + where
                + " ORDER BY p.seq DESC LIMIT ?",
                (scope, limit),
            )
            for row in rows:
                item = dict(row)
                item["id"] = f"progress-{item.pop('seq')}"
                item["session_title"] = sessions[item["session_id"]]
                detail = json.loads(item.pop("detail"))
                for key in ("job_id", "scheduler_job_id", "attempt"):
                    item[key] = detail.get(key)
                events.append(item)
    return {"events": events, "totals": totals, "unread": counts[0], "through": counts[1]}


def mark_read(
    progress: ProgressStore, sessions: dict[str, str], seq: int | None, through: int | None
) -> bool:
    """A bulk action must not consume later arrivals, even during a concurrent poll."""
    where = ELIGIBLE + (" AND p.seq=?" if seq is not None else "")
    args = [datetime.now(UTC).isoformat(), json.dumps(list(sessions))]
    if seq is not None:
        args.append(seq)
    if through is not None:
        where += " AND p.seq<=?"
        args.append(through)
    with progress.connect() as db:
        if (
            seq is not None
            and not db.execute("SELECT 1 FROM progress p WHERE " + where, args[1:]).fetchone()
        ):
            return False
        db.execute(
            "INSERT OR IGNORE INTO progress_reads(seq,read_at) SELECT p.seq,? FROM progress p "
            "WHERE " + where + " AND NOT EXISTS (SELECT 1 FROM progress_reads r WHERE r.seq=p.seq)",
            args,
        )
    return True


async def progress_query(state, operation, *args) -> dict | bool:
    sessions = await local_sessions(state.store)
    return await asyncio.to_thread(operation, state.calculation_chat.progress, sessions, *args)
