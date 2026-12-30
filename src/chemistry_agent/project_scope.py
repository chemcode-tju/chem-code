"""Turn-local project identity. Never accept a project or owner ID from an agent."""

import json
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class ProjectScope:
    project_id: str
    lead_id: str
    session_id: str
    owner_id: str | None
    role: Literal["lead", "worker"]
    local: bool = False
    prompt: str = ""
    compute_host: str = ""
    revision: int = 0
    compact_prompt: str = ""
    generated: bool = False
    reporting: bool = False


current_project: ContextVar[ProjectScope | None] = ContextVar("current_project", default=None)
# Set only by the server from the durable dispatch, never by a prompt or tool argument.
external_review: ContextVar[bool] = ContextVar("external_review", default=False)


def project_prompt(*, compact: bool = False) -> str:
    """Re-inject the current brief even on native resume or after compaction."""
    scope = current_project.get()
    if not scope or not scope.prompt:
        return ""
    return (scope.compact_prompt if compact and scope.compact_prompt else scope.prompt) + "\n\n"


def project_role() -> str:
    """Only the platform-authored first line may become a system instruction."""
    scope = current_project.get()
    return scope.prompt.partition("\n")[0] if scope else ""


def small_project_prompt() -> str:
    """Leave room for the next turn when the tool catalog fills most of a small model window."""
    role, _, reference = project_prompt(compact=True).partition("\n")
    if not reference.strip():
        return role
    data = json.loads(reference)
    for key, half in (("memory", 96), ("goal", 40), ("instructions", 80)):
        value = data.get(key, "")
        if len(value) > half * 2:
            data[key] = value[:half] + f"…[project_overview section={key}]…" + value[-half:]
    if data.get("recent_threads"):
        data["recent_threads"] = [
            {k: thread[k] for k in ("id", "status")} for thread in data["recent_threads"]
        ]
    if data.get("inbox"):
        latest = data["inbox"][0]
        data["inbox"] = [
            {
                "from_session_id": latest["from_session_id"],
                "message": latest["message"][:60],
                "truncated": latest["truncated"] or len(latest["message"]) > 60,
            }
        ]
    return role + "\n" + json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def assign_plan_hosts(data: object) -> object:
    """Bind new task/job nodes to an explicit worker target before schema validation.

    A lead (or unpinned worker) can use different hosts for each step of one plan.
    Host selection never supplies queue, resources, permissions or scientific gates.
    """
    scope = current_project.get()
    if not scope or not scope.compute_host or not isinstance(data, dict):
        return data
    if not isinstance(data.get("nodes"), list):
        return data
    host = scope.compute_host
    nodes = []
    for raw in data["nodes"]:
        node = raw
        if isinstance(raw, dict):
            if raw.get("kind") == "task":
                if raw.get("execution_host") not in (None, "", host):
                    raise ValueError(f"该线程已指定计算目标 {host}，研究步骤主机不匹配。")
                node = {**raw, "execution_host": host}
            elif raw.get("kind") == "job" and isinstance(raw.get("job"), dict):
                if raw["job"].get("host") not in (None, "", host):
                    raise ValueError(f"该线程已指定计算目标 {host}，作业主机不匹配。")
                node = {**raw, "job": {**raw["job"], "host": host}}
        nodes.append(node)
    return {**data, "nodes": nodes}
