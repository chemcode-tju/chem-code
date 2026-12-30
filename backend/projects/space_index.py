"""Read-only projection of a project's conversations, attachments and calculation records."""

from __future__ import annotations

import asyncio
import json
import mimetypes
import re
import stat
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import quote
from uuid import NAMESPACE_URL, UUID, uuid5

from chemistry_agent.compute.execution.plan_index import read_plans
from chemistry_agent.core.errors import AgentError
from chemistry_agent.knowledge.research import project_step
from chemistry_agent.monitoring.continuation_index import fetch
from chemistry_agent.projects.files import _visible
from chemistry_agent.projects.library import _safe_file, _source
from chemistry_agent.storage.file_types import (
    GZIP_TRAJECTORY,
    MEDIA_TYPES,
    TRAJECTORY_EXTENSIONS,
    TRAJECTORY_NAME,
)
from chemistry_agent.storage.filesystems.local import open_directory
from chemistry_agent.storage.local_files import child_stat
from chemistry_agent.storage.store import Store

_STRUCTURES = TRAJECTORY_EXTENSIONS | {
    ".mol",
    ".mol2",
    ".sdf",
    ".arc",
    ".lmp",
    ".res",
    ".gen",
    ".cube",
    ".cell",
    ".cml",
    ".xsf",
    ".axsf",
    ".dcd",
    ".pqr",
    ".pdbqt",
    ".coord",
    ".car",
    ".lammpstrj",
}
_DATA = {
    ".csv",
    ".tsv",
    ".xls",
    ".xlsx",
    ".ods",
    ".json",
    ".jsonl",
    ".ndjson",
    ".xml",
    ".dat",
    ".data",
    ".npy",
    ".npz",
    ".h5",
    ".hdf5",
    ".parquet",
    ".feather",
    ".xvg",
    ".log",
    ".out",
    ".ener",
    ".edr",
    ".nrg",
    ".lammps",
    ".pt",
    ".pth",
    ".ckpt",
    ".model",
}
_DOCUMENTS = {
    ".txt",
    ".doc",
    ".docx",
    ".odt",
    ".rtf",
    ".tex",
    ".bib",
    ".html",
    ".ppt",
    ".pptx",
    ".py",
    ".ipynb",
    ".sh",
    ".yaml",
    ".yml",
    ".toml",
    ".in",
    ".inp",
    ".top",
    ".itp",
}


def file_kind(name: str) -> str:
    """Use the same chemistry categories for immutable attachments and live directory files."""
    leaf = PurePosixPath(name).name.casefold()
    suffix = PurePosixPath(leaf).suffix
    if suffix in {".md", ".markdown", ".pdf"} or (
        suffix in _DOCUMENTS | {""} and any(tag in leaf for tag in ("报告", "report"))
    ):
        return "report"
    if MEDIA_TYPES.get(suffix, "").startswith("image/") or suffix in {
        ".tif",
        ".tiff",
        ".svg",
        ".heic",
    }:
        return "image"
    if suffix in _STRUCTURES or TRAJECTORY_NAME.match(leaf) or GZIP_TRAJECTORY.search(leaf):
        return "structure"
    if suffix in _DATA or re.match(
        r"^(?:outcar|oszicar|doscar|eigenval|procar|vasprun|log\.lammps)(?:$|[._-])", leaf
    ):
        return "data"
    if suffix in _DOCUMENTS or leaf in {"incar", "kpoints", "potcar", "readme", "makefile"}:
        return "document"
    return "other"


MAX_FILES = 800
MAX_ARTIFACTS = 200
MAX_REPORTS = 80
MAX_STEPS = 160
MAX_EVENTS = 80
MAX_REPLIES = 120
PER_SESSION = 4
BODY_LIMIT = 8000

# Retain the ordinary chats in a project without changing their delegation rights.
_MEMBERS = """
    SELECT s.id,coalesce(nullif(s.summary_title,''),s.title) AS title,s.updated_at,
        CASE WHEN l.lead_id=s.id THEN 'lead' WHEN t.session_id IS NOT NULL THEN 'worker'
             ELSE 'chat' END AS role
    FROM projects p JOIN project_sessions ps ON ps.project_id=p.id
    JOIN sessions s ON s.id=ps.session_id AND s.owner_id IS p.owner_id
    LEFT JOIN project_leads l ON l.project_id=p.id
    LEFT JOIN project_threads t ON t.project_id=p.id AND t.session_id=s.id
    WHERE p.id=?1 AND p.owner_id IS ?2
      AND NOT EXISTS (SELECT 1 FROM task_agent_sessions a WHERE a.session_id=s.id)
"""

# Match project_library's provenance rules. An output can be linked elsewhere
# as an input, but only its producing session owns the immutable version.
_FILES = f"""
    WITH members AS ({_MEMBERS}), linked(session_id,file_id,priority,pos,created) AS (
        SELECT session_id,file_id,0,rowid,NULL FROM workspace_outputs
        WHERE session_id IN (SELECT id FROM members) AND (?3 IS NULL OR file_id=?3)
        UNION ALL SELECT q.session_id,f.value,1,q.rowid,q.created_at
        FROM chat_requests q,json_each(CASE WHEN json_valid(q.body) THEN q.body END,'$.file_ids') f
        WHERE q.session_id IN (SELECT id FROM members) AND q.status='completed'
          AND (?3 IS NULL OR f.value=?3)
          AND coalesce(CASE WHEN json_valid(q.body) THEN json_extract(q.body,'$.session_id') END,
                       q.session_id)=q.session_id
        UNION ALL SELECT session_id,file_id,2,rowid,NULL FROM session_files
        WHERE session_id IN (SELECT id FROM members) AND (?3 IS NULL OR file_id=?3)
    ), ranked AS (
        SELECT *,row_number() OVER (PARTITION BY file_id ORDER BY priority,pos) AS origin
        FROM linked
    ), files AS (
        SELECT a.id,a.name,a.size,a.on_disk,m.id AS session_id,r.id AS run_id,w.sha256,
               w.modified_ns,coalesce(w.path,a.name) AS path,coalesce(l.created,m.updated_at) AS at,
               CASE WHEN w.file_id IS NULL THEN 'input' ELSE 'output' END AS source,
               coalesce(w.rowid,a.rowid) AS pos,coalesce(w.path,a.id) AS version_key
        FROM ranked l JOIN members m ON m.id=l.session_id
        JOIN attachments a ON a.id=l.file_id AND a.owner_id IS ?2
        LEFT JOIN workspace_outputs w ON w.file_id=a.id
        LEFT JOIN runs r ON r.id=w.run_id AND r.session_id=m.id
        WHERE l.origin=1 AND (w.file_id IS NULL OR (w.session_id=m.id AND w.size=a.size))
          AND (a.on_disk=1 OR (a.on_disk=0 AND length(a.content)=a.size))
          AND NOT EXISTS (SELECT 1 FROM workspace_output_exclusions x WHERE x.file_id=a.id)
          AND NOT EXISTS (SELECT 1 FROM workspace_sources o WHERE o.file_id=a.id
              AND instr('/'||lower(o.path)||'/','/archive/')>0)
    )
    SELECT *,row_number() OVER (PARTITION BY session_id,source,version_key
        ORDER BY modified_ns DESC,pos DESC) AS depth,
        count(*) OVER (PARTITION BY session_id,source,version_key) AS versions
    FROM files ORDER BY depth,coalesce(modified_ns/1e9,unixepoch(at)) DESC,pos DESC LIMIT ?4
"""


def _uuid(value: str) -> bool:
    try:
        return str(UUID(value)) == value
    except (ValueError, AttributeError, TypeError):
        return False


def _available(directory: Path, row: dict) -> bool:
    """Never read the mutable source, load a blob or follow a substituted attachment link."""
    path = PurePosixPath(row["path"])
    if (
        not _uuid(row["id"])
        or not _safe_file(row)
        or path.is_absolute()
        or path.name != row["name"]
        or not all(_visible(part) for part in row["path"].split("/"))
    ):
        return False
    if not row["on_disk"]:
        return True
    if any(part.casefold() == "archive" for part in directory.parts):
        return False
    try:
        with _source(directory, row, None):
            return True
    except (AgentError, OSError):
        return False


def _metadata(row: dict) -> dict:
    names = ("id", "session_id", "run_id", "name", "size", "source", "path", "sha256")
    mime = mimetypes.guess_type(row["name"])[0] or "application/octet-stream"
    return {
        **{k: row[k] for k in names},
        "file_id": row["id"],
        "on_disk": bool(row["on_disk"]),
        "mime": mime,
    }


async def project_file(
    state: Any, project_id: str, owner_id: str | None, file_id: str
) -> dict | None:
    """Resolve a single current attachment, including versions beyond the overview limit."""
    if not _uuid(file_id):
        return None
    store = state.store
    params = (project_id, owner_id, file_id, 1)
    async with store.lock:
        rows = await fetch(store, _FILES, params)
    if not rows or not await asyncio.to_thread(_available, store.attachment_dir, rows[0]):
        return None
    async with store.lock:
        if rows != await fetch(store, _FILES, params):
            return None
    return _metadata(rows[0])


def _stamp(*values: object) -> str:
    for value in values:
        try:
            if isinstance(value, (int, float)) and value > 0:
                return datetime.fromtimestamp(value, UTC).isoformat()
            if isinstance(value, str) and value:
                moment = datetime.fromisoformat(value)
                return moment.astimezone(UTC).isoformat()
        except (ValueError, OverflowError, OSError):
            continue
    return ""


def _file_items(directory: Path, rows: list[dict]) -> list[dict]:
    items = []
    for row in rows:
        if not _available(directory, row):
            continue
        data = _metadata(row)
        source = data["source"]
        group = (
            str(uuid5(NAMESPACE_URL, f"{row['session_id']}:{row['path']}"))
            if source == "output"
            else row["id"]
        )
        items.append(
            {
                **{
                    k: v
                    for k, v in data.items()
                    if k not in {"sha256", "on_disk"} and v is not None
                },
                "id": f"{source}:{row['id']}",
                "kind": file_kind(row["name"]),
                "title": row["name"],
                "summary": row["path"] if source == "output" else "会话附件",
                "at": _stamp((row["modified_ns"] or 0) / 1e9, row["at"]),
                "group": f"{source}:{group}",
                "version": row["versions"] - row["depth"] + 1,
                "versions": row["versions"],
            }
        )
    return items


# A worker's automatic diagnosis may appear as both a run and a project report.
_PUBLIC_RUN = """
    (r.id IS NULL OR (r.status='completed' AND json_valid(r.context_info) AND
        NOT coalesce(json_extract(r.context_info,'$.manual_compaction'),0) AND
        coalesce(json_extract(r.context_info,'$.automation_event'),'') NOT IN
        ('diagnosis','submission')))
"""
_REPORTS = f"""
    SELECT p.event,p.session_id,p.status,p.created_at,r.id AS run_id,
           substr(coalesce(nullif(r.answer,''),p.summary),1,?3) AS body
    FROM project_reports p JOIN project_threads t ON t.session_id=p.session_id
    LEFT JOIN runs r ON r.id=p.event AND r.session_id=p.session_id
    WHERE t.project_id=?1 AND p.session_id IN (SELECT value FROM json_each(?2))
        AND p.status IN ('completed','waiting') AND p.event NOT LIKE 'message-%'
        AND {_PUBLIC_RUN}
    ORDER BY p.rowid DESC LIMIT ?4
"""

# Read only public final text. Legacy imports may have no corresponding run;
# never return raw message payloads, tool arguments or provider reasoning.
_REPLIES = f"""
    WITH recent AS (
        SELECT m.seq,m.session_id,CASE WHEN json_valid(m.payload) THEN m.payload END AS data
        FROM json_each(?1) s JOIN messages m ON m.session_id=s.value
        WHERE m.seq IN (SELECT seq FROM messages prev INDEXED BY messages_session
            WHERE prev.session_id=s.value
            AND prev.task_event IS NULL ORDER BY seq DESC LIMIT 48)
    ), answers AS (
        SELECT seq,session_id,json_extract(data,'$.content') AS body,
               json_extract(data,'$.created_at') AS created,
               row_number() OVER (PARTITION BY session_id ORDER BY seq DESC) AS turn
        FROM recent
        WHERE json_extract(data,'$.role')='assistant' AND json_type(data,'$.content')='text'
          AND json_extract(data,'$.tool_calls[0]') IS NULL
          AND coalesce(json_extract(data,'$.channel'),'final')='final'
          AND coalesce(json_extract(data,'$.internal'),0)=0
          AND coalesce(json_extract(data,'$.hidden'),0)=0
          AND coalesce(json_extract(data,'$.status'),'completed') IN ('completed','done','final')
        ORDER BY turn,seq DESC LIMIT ?2
    )
    SELECT a.seq,a.session_id,substr(a.body,1,?3) AS body,r.id AS run_id,
           coalesce(r.finished_at,a.created) AS at
    FROM answers a LEFT JOIN runs r ON r.id=(
        SELECT id FROM runs v WHERE v.session_id=a.session_id AND v.status='completed'
        AND v.answer=a.body ORDER BY v.rowid DESC LIMIT 1
    )
    WHERE {_PUBLIC_RUN}
    ORDER BY a.turn,a.seq DESC
"""

_PRIVATE = re.compile(
    r"<(think|thinking|analysis|reasoning|reasoning_content)\b[^>]*>.*?(?:</\1\s*>|$)",
    re.I | re.S,
)
_GREETING = re.compile(
    r"(?:收到|你好|您好|好的|hello|hi)[!！,，。\s]*"
    r"(?:(?:中文)?(?:对话|连接|通信|测试)(?:正常|成功)[!！,，。\s]*)?"
    r"(?:(?:你|您)?(?:想|需要|可以)(?:测试|试试|让我帮|我帮|帮你)[^。！\n\d]{0,24}[?？])?",
    re.I,
)
_NOISE = re.compile(
    r"^[⚠️❌!\s>*-]*(?:api error\b|error[:：]|traceback \(most recent|"
    r"http(?: error)?\s*[45]\d\d[: \-]|no capacity available|"
    r"(?:unavailable|resource_exhausted)\s*\(|(?:服务|模型服务)暂时不可用|"
    r"(?:本轮|本次)(?:意外中断|处理失败)|(?:后台 )?Agent 已开始处理|"
    r"(?:后台任务结束事件|项目监控接续|监控接续|线程消息|项目转发))",
    re.I,
)


def _public_text(value: str) -> str:
    body = _PRIVATE.sub("", value).strip()
    if not body or _NOISE.match(body) or re.search(r"</(?:think|analysis|reasoning)>", body, re.I):
        return ""
    if re.match(r"^(?:analysis|thinking|reasoning|思考过程|内部推理)\s*[:：\n]", body, re.I):
        return ""
    return "\n".join(line for line in body.splitlines() if not _NOISE.match(line)).strip()


def _response_items(
    members: dict[str, dict], reports: list[dict], replies: list[dict]
) -> tuple[list[dict], bool]:
    items, seen = [], set()
    counts: dict[str, int] = {}
    replies_added = 0
    truncated = len(reports) > MAX_REPORTS
    for source, records in (("report", reports[:MAX_REPORTS]), ("message", replies)):
        for row in records:
            session = row["session_id"]
            body = _public_text(row["body"])
            if not body or (source == "message" and (session, body) in seen):
                continue
            if source == "message":
                if _GREETING.fullmatch(body) or (len(body) < 6 and not re.search(r"\d", body)):
                    continue
                if counts.get(session, 0) >= PER_SESSION or replies_added >= MAX_REPLIES:
                    truncated = True
                    continue
                counts[session] = counts.get(session, 0) + 1
                replies_added += 1
            seen.add((session, body))
            clipped = len(body) > BODY_LIMIT
            truncated |= clipped
            title = members[session]["title"]
            text = " ".join(body.split())
            item = {
                "id": f"{source}:{row.get('event', row.get('seq'))}",
                "kind": "report" if source == "report" else "progress",
                "session_id": session,
                "source": source,
                "title": title
                if source == "report"
                else body.splitlines()[0].lstrip("#* ")[:72] or title,
                "body": body[:BODY_LIMIT] + ("…" if clipped else ""),
                "summary": text[:220] + ("…" if len(text) > 220 else ""),
                "at": _stamp(row.get("created_at"), row.get("at"), members[session]["updated_at"]),
                "status": row.get("status", "completed"),
            }
            if row.get("run_id"):
                item["run_id"] = row["run_id"]
            items.append(item)
    return items, truncated


_EVENTS = """
    SELECT i.key,i.session_id,i.host,i.job_id,i.status,i.state,i.detail,i.updated,
        CASE WHEN json_valid(i.data) THEN json_extract(i.data,'$.plan_id') END AS plan_id,
        CASE WHEN json_valid(i.data) THEN json_extract(i.data,'$.node_id') END AS node_id
    FROM continuation_items i JOIN project_message_members m
    ON m.project_id=i.project_id AND m.id=i.session_id
    WHERE i.project_id=? AND i.source!='batch' AND i.session_id IN (SELECT value FROM json_each(?))
    ORDER BY i.updated DESC LIMIT ?
"""


def _event_item(row: dict) -> dict:
    summary = [f"Slurm {row['state']}", row["detail"]]
    if row["state"] == "COMPLETED":
        summary.append("科学收敛需另行核对")
    return {
        "id": f"continuation:{row['key']}",
        "source": "continuation",
        "kind": "progress",
        "title": f"监控接续 · {row['host']} #{row['job_id']}",
        "summary": " · ".join(part for part in summary if part)[:500],
        "at": _stamp(row["updated"]),
        **{key: row[key] for key in ("session_id", "status", "plan_id", "node_id") if row[key]},
    }


_STEP = {
    "pending": "等待执行",
    "running": "执行中",
    "completed": "已完成",
    "failed": "执行失败",
    "blocked": "受阻",
    "stopped": "已停止",
    "paused": "已暂停",
    "preparing": "准备中",
    "queued": "已排队",
    "submitted": "已提交",
    "needs_review": "需复核",
}


def _step_item(plan: dict, node: dict, fallback: str) -> dict:
    step = project_step(node, plan["runtime"])
    state = plan["runtime"][node["id"]]
    job = state["job"]
    status = step["status"] or plan["status"]
    facts = [f"步骤{_STEP.get(status, status)}"]
    if plan.get("imported") or step["historical"]:
        facts.append("历史记录")
    if step["scheduler_id"]:
        facts.append(f"{step['host'] or ''} #{step['scheduler_id']}".strip())
    if step["scheduler"]:
        facts.append(f"Slurm {step['scheduler']}")
    evidence = step["evidence"]
    for key, label, unit in (
        ("energy_ev", "E₀", "eV"),
        ("free_force", "自由原子最大力", "eV/Å"),
        ("neb_force", "NEB 投影最大力", "eV/Å"),
        ("neb_target", "NEB 阈值", "eV/Å"),
    ):
        if key in evidence:
            facts.append(f"{label} {evidence[key]} {unit}")
    for key, label in (("electronic", "电子"), ("ionic", "离子")):
        if key in evidence:
            facts.append(label + ("已收敛" if evidence[key] else "未收敛"))
    if evidence.get("neb_status"):
        facts.append(f"NEB {evidence['neb_status']}")
    if (
        step["scheduler"] == "COMPLETED"
        and not {"electronic", "ionic", "neb_status"} & evidence.keys()
    ):
        facts.append("科学收敛未核实")
    return {
        "id": f"plan:{plan['session_id']}:{plan['id']}:{node['id']}",
        "kind": "progress",
        "source": "plan",
        "title": f"{plan['title']} · {node['title']}"[:220],
        "summary": " · ".join(facts),
        "at": _stamp(
            job.get("completed_at"),
            state.get("finished_at"),
            job.get("checked_at"),
            plan["updated_at"],
            fallback,
        ),
        "session_id": plan["session_id"],
        "plan_id": plan["id"],
        "node_id": node["id"],
        "status": status,
    }


_INTERNAL = {
    "inputs.json",
    "file_inputs.json",
    "model.py",
    "sandbox.sb",
    "execution.log",
    "_dependency_cache",
    "_job_inputs",
}


def _artifact(root: Path, step: dict, path: str) -> dict | None:
    """Resolve only an analysis output named by the workflow's public manifest."""
    session, plan, node = step["session_id"], step["plan_id"], step["node_id"]
    if (
        not _uuid(plan)
        or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", node)
        or not isinstance(path, str)
        or not path
        or len(path) > 2048
        or any(not _visible(part) or part.casefold() in _INTERNAL for part in path.split("/"))
    ):
        return None
    relative = PurePosixPath(session, "plan_runs", plan, node, path)
    try:
        with open_directory(root, relative.parent) as directory:
            info = child_stat(directory, relative.name)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return None
    except OSError:
        return None
    base = f"/api/automation/chat/{session}/workflows/{plan}/artifacts/{node}/{quote(path)}"
    inline = relative.suffix.casefold() in {".png", ".svg", ".jpeg", ".jpg", ".webp"}
    return {
        "id": f"plan:{uuid5(NAMESPACE_URL, str(relative))}",
        "kind": file_kind(relative.name),
        "source": "plan",
        "title": relative.name,
        "summary": step["title"],
        "name": relative.name,
        "path": path,
        "url": base + "?preview=true" if inline else base,
        "download_url": base,
        "session_id": session,
        "plan_id": plan,
        "node_id": node,
        "at": _stamp(info.st_mtime, step["at"]),
        "size": info.st_size,
        "mime": mimetypes.guess_type(relative.name)[0] or "application/octet-stream",
    }


def _steps(root: Path | None, members: dict[str, dict]) -> tuple[list[dict], bool]:
    if not root or any(p.casefold() == "archive" for p in root.parts) or root.is_symlink():
        return [], False
    titles = {sid: row["title"] for sid, row in members.items() if _uuid(sid)}
    plans, unreadable = read_plans(root, titles, include_history=True)
    items, artifacts = [], {}
    for plan in plans:
        for node in plan["nodes"]:
            if len(items) >= MAX_STEPS:
                return [*items, *artifacts.values()], True
            fallback = members[plan["session_id"]]["updated_at"]
            step = _step_item(plan, node, fallback)
            items.append(step)
            if node["kind"] != "analysis" or step["status"] != "completed":
                continue
            for path in plan["runtime"][node["id"]].get("published", ()):
                if len(artifacts) >= MAX_ARTIFACTS:
                    unreadable += 1
                    break
                if item := _artifact(root, step, path):
                    artifacts[item["id"]] = item
    return [*items, *artifacts.values()], bool(unreadable)


async def _scope(store: Store, project_id: str, owner_id: str | None) -> tuple[dict, list[dict]]:
    params = (project_id, owner_id)
    project = await store._one(
        "SELECT p.id,p.name,l.lead_id,coalesce(l.goal,'') AS goal,coalesce(l.memory,'') AS memory,"
        "coalesce(l.host_id,'local') AS host_id,coalesce(l.directory,'') AS directory "
        "FROM projects p LEFT JOIN project_leads l ON l.project_id=p.id AND EXISTS ("
        "SELECT 1 FROM project_sessions m JOIN sessions s ON s.id=m.session_id "
        "WHERE m.project_id=p.id AND s.id=l.lead_id AND s.owner_id IS p.owner_id) "
        "WHERE p.id=? AND p.owner_id IS ?",
        params,
    )
    if not project:
        raise AgentError("project_not_found", "项目不存在。", 404)
    sessions = await fetch(
        store, _MEMBERS + " ORDER BY role='lead' DESC, s.updated_at DESC,s.id", params
    )
    return dict(project), sessions


async def project_index(state: Any, project_id: str, owner_id: str | None) -> dict:
    """Collect registered records only. Never scan a live workspace or contact an agent."""
    store = state.store
    params = (project_id, owner_id, None, MAX_FILES + 1)
    async with store.lock:
        project, sessions = await _scope(store, project_id, owner_id)
        members = {row["id"]: row for row in sessions}
        ids = json.dumps(list(members))
        files = await fetch(store, _FILES, params)
        reports = await fetch(store, _REPORTS, (project_id, ids, BODY_LIMIT + 1, MAX_REPORTS + 1))
        replies = await fetch(store, _REPLIES, (ids, MAX_REPLIES * 4 + 1, BODY_LIMIT + 1))
        events = await fetch(store, _EVENTS, (project_id, ids, MAX_EVENTS + 1))
        revision = store.db.total_changes

    settings = getattr(state, "settings", None)
    root = None
    if (
        owner_id is None
        and not getattr(settings, "auth_enabled", False)
        and getattr(settings, "automation_enabled", False)
    ):
        root = state.calculation_chat.root
    file_items, (steps, incomplete) = await asyncio.gather(
        asyncio.to_thread(_file_items, store.attachment_dir, files[:MAX_FILES]),
        asyncio.to_thread(_steps, root, members),
    )
    responses, clipped = _response_items(members, reports, replies)
    truncated = (
        clipped
        or incomplete
        or len(files) > MAX_FILES
        or len(events) > MAX_EVENTS
        or len(replies) > MAX_REPLIES * 4
    )
    # The filesystem pass runs outside the store lock. Revoke stale visibility
    # before returning if membership or an attachment changed during that pass.
    async with store.lock:
        if store.db.total_changes != revision:
            project, sessions = await _scope(store, project_id, owner_id)
            members = {row["id"]: row for row in sessions}
            current = {row["id"]: row for row in await fetch(store, _FILES, params)}
            safe = {row["id"] for row in files if current.get(row["id"]) == row}
            file_items = [item for item in file_items if item["file_id"] in safe]
    items = [*file_items, *steps, *responses, *(_event_item(row) for row in events[:MAX_EVENTS])]
    visible = [item for item in items if item["session_id"] in members]
    visible.sort(key=lambda item: item["at"], reverse=True)
    return {"project": project, "sessions": sessions, "items": visible, "truncated": truncated}
