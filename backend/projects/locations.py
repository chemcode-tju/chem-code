"""Project data roots, agent workspaces and target clusters are independent choices."""

import sys
from collections.abc import Callable
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import TYPE_CHECKING, Any

from chemistry_agent.agents.adapters.service import BackendSettings, SessionSelection
from chemistry_agent.compute.hosts.registry import Hosting, validate_directory
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import StrictModel
from chemistry_agent.projects.scope import current_project

if TYPE_CHECKING:
    from chemistry_agent.agents.tools import Tool
    from chemistry_agent.storage.store import Store


def clean_directory(value: str) -> str:
    """Keep the path in its host's namespace. Never resolve an SSH path on this computer."""
    path = validate_directory(value)
    parsed = PureWindowsPath(path) if PureWindowsPath(path).drive else PurePosixPath(path)
    if (path.startswith("/") and parsed.anchor != "/") or (parsed.anchor and not parsed.name):
        raise ValueError("请指定具体的项目文件夹。")
    if any(part.casefold() == "archive" for part in parsed.parts) or any(
        ord(ch) < 32 for ch in path
    ):
        raise ValueError("项目目录包含排除的文件夹或无效字符。")
    return path


def local_project_root(directory: str) -> Path:
    """Normalize only macOS's system aliases before no-follow directory traversal."""
    path = Path(directory).expanduser()
    if sys.platform == "darwin" and len(path.parts) > 1 and path.parts[1] in {"tmp", "var"}:
        alias = Path("/", path.parts[1])
        if alias.is_symlink() and alias.readlink() == Path("private", path.parts[1]):
            return Path("/private", *path.parts[1:])
    return path


def require_location(hosting: Hosting, host_id: str, directory: str, local: bool) -> None:
    if not local and (host_id != "local" or directory):
        raise AgentError("automation_local_only", "请在本机工作台设置项目目录与服务器。", 403)
    if host_id != "local":
        hosting.host(host_id)
        if directory and not directory.startswith(("/", "~/")):
            raise AgentError("project_directory_invalid", "请使用服务器上的绝对路径。", 422)
    elif directory:
        try:
            path = local_project_root(directory)
            if not path.is_absolute():
                raise ValueError
            # The reader opens each component without following links. Allow a
            # new folder, but reject impossible roots before creating the lead.
            for part in (*reversed(path.parents), path):
                if part.name.casefold() == "archive" or part.is_symlink() or (
                    sys.platform == "win32" and getattr(part, "is_junction", lambda: False)()
                ):
                    raise ValueError
                if not part.exists():
                    break
                if not part.is_dir():
                    raise ValueError
        except (OSError, RuntimeError, ValueError) as exc:
            raise AgentError(
                "project_directory_invalid", "请选择可用的项目文件夹，避免使用符号链接。", 422
            ) from exc


def workspace_folder(
    project: str, host: str, directory: str, agent_host: str, worker: str = ""
) -> str:
    if host != agent_host:
        return ""
    root = directory or (f"~/ChemCode/projects/{project}" if host != "local" else "")
    if root and worker:
        return f"{root.rstrip('/')}/.chem-code/threads/{worker}"
    return root


async def folder_for_agent(store: "Store", session: str, agent_host: str) -> str:
    """An agent on another machine keeps its private workspace, even for absolute paths."""
    row = await store._one(
        "SELECT l.* FROM project_leads l LEFT JOIN project_threads t "
        "ON t.project_id=l.project_id AND t.session_id=? "
        "WHERE l.lead_id=? OR t.session_id=? LIMIT 1",
        (session, session, session),
    )
    if not row:
        return ""
    return workspace_folder(
        row["project_id"],
        row["host_id"],
        row["directory"],
        agent_host,
        session if session != row["lead_id"] else "",
    )


async def bind_lead(store: "Store", session: str, *, initial: bool) -> None:
    """Set the lead's own workspace. A change never moves or deletes existing files."""
    if initial:
        row = await store._one("SELECT payload FROM agent_backend_settings WHERE id=1")
        config = BackendSettings.model_validate_json(row["payload"]) if row else BackendSettings()
        config.workspace_path = config.workspace_id = ""
        config.working_directory = await folder_for_agent(store, session, config.host_id)
        await store.db.execute(
            "INSERT INTO agent_bindings(session_id,backend,config) VALUES(?,?,?)",
            (session, config.default_backend, config.model_dump_json()),
        )
        return
    row = await store._one("SELECT config FROM agent_bindings WHERE session_id=?", (session,))
    config = BackendSettings.model_validate_json(row["config"])
    directory = await folder_for_agent(store, session, config.host_id)
    if directory != config.working_directory or config.workspace_path:
        config.working_directory = directory
        config.workspace_id = config.workspace_path = ""
        await store.db.execute(
            "UPDATE agent_bindings SET config=?,external_thread_id=NULL,"
            "external_turn_id=NULL,turn_state=NULL WHERE session_id=?",
            (config.model_dump_json(), session),
        )


def require_compute(hosting: Hosting, compute_host: str) -> None:
    if compute_host and hosting.host(compute_host)["transport"] != "ssh":
        raise AgentError("job_host_unknown", "计算节点须为已启用的 SSH 服务器。", 422)


def agent_settings(
    hosting: Hosting, default: BackendSettings, instance: str, model: str
) -> tuple[str, BackendSettings, str]:
    """Resolve a registered instance; never accept an executable, credential or grant."""
    item = next((a for a in hosting.agents(default) if a["id"] == instance), None)
    if not item:
        raise AgentError("agent_instance_missing", "请先添加或启用该 Agent。", 409)
    backend = item["backend"]
    choice = SessionSelection(backend=backend, instance_id=instance, permission="user")
    resolved = hosting.resolve(choice, default)
    model = model or item["model"]
    if backend != "builtin":
        resolved[f"{backend}_model"] = model
        resolved[f"{backend}_effort"] = item["effort"]
    else:
        resolved["reasoning_effort"] = item["effort"]
    return backend, BackendSettings.model_validate(default.model_dump() | resolved), model


def require_binding(hosting: Hosting, backend: str, config: BackendSettings) -> None:
    """Do not redirect a queued turn to an instance that moved to a different host."""
    choice = SessionSelection(backend=backend, instance_id=config.instance_id, permission="user")
    current = hosting.resolve(choice, config)
    if current["host_id"] != config.host_id or (
        backend != "builtin"
        and current[f"{backend}_executable"] != getattr(config, f"{backend}_executable")
    ):
        raise AgentError("agent_instance_changed", "Agent 位置已变更，请重新选择。", 409)


class Inventory(StrictModel):
    pass


def agents_tool(state: Callable[[], Any]) -> "Tool":
    from chemistry_agent.agents.tools import Tool, ToolContext

    async def agents(_: Inventory, context: ToolContext) -> dict:
        scope = current_project.get()
        if not scope or scope.role != "lead" or scope.session_id != context.session_id:
            raise AgentError("project_scope", "请在项目主对话中选择 Agent。", 403)
        if not scope.local:
            return {
                "agents": [{"id": "local-builtin", "host_id": "local", "backend": "builtin"}],
                "compute_hosts": [],
            }
        router = state().agent_backends
        enabled = {row["id"] for row in router.hosting.hosts() if row["enabled"]}
        return {
            "agents": [
                {key: row[key] for key in ("id", "name", "backend", "host_id", "model")}
                for row in router.hosting.agents(await router.settings())
                if row["enabled"] and row["host_id"] in enabled
            ],
            "compute_hosts": sorted(enabled - {"local"}),
            "automation_enabled": bool(state().settings.automation_enabled),
        }

    return Tool(
        "project_agents",
        "List enabled Agent instance IDs and SSH compute hosts. No probing or connection. "
        "Choose instance_id for the worker, compute_host separately for its calculation plan.",
        Inventory,
        agents,
        True,
    )
