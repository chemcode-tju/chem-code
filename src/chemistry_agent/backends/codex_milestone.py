"""Supply the local project planner on older Codex threads without changing their history."""

from __future__ import annotations

import asyncio
import json
import re
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

from chemistry_agent.backends import mcp_bridge
from chemistry_agent.backends.transport import CodexTransport
from chemistry_agent.hosting.native import current_native
from chemistry_agent.project_scope import current_project, external_review
from chemistry_agent.provider import ToolCall
from chemistry_agent.tools import ToolContext, ToolRegistry

TOOL = "project_milestone"
BRIDGE_SCRIPT = str(Path(mcp_bridge.__file__).resolve())


def _already_offered(home: Path | None, thread: str) -> bool:
    """Only examine session metadata for this exact, private thread under its writer lease."""
    if not home or not re.fullmatch(r"[\w-]+", thread):
        return False
    try:
        path = next((home / "sessions").glob(f"????/??/??/rollout-*-{thread}.jsonl"), None)
        if not path or path.is_symlink() or not path.is_file():
            return False
        with path.open("rb") as stream:
            header = json.loads(stream.readline(2_000_000))
        data = header["payload"]
        return bool(
            header["type"] == "session_meta"
            and data["id"] == thread
            and any(tool["name"] == TOOL for tool in data.get("dynamic_tools", []))
        )
    except (KeyError, TypeError, ValueError, OSError):
        return False


@asynccontextmanager
async def resumed_planner(
    registry: ToolRegistry, rpc: CodexTransport, thread: str | None, session: str, run: str
) -> AsyncIterator[dict]:
    """Codex freezes dynamicTools at thread/start. Scope the missing tool to this user turn."""
    project = current_project.get()
    if (
        not thread
        or not project
        or not project.reporting
        or project.generated
        or project.owner_id
        or project.lead_id != session
        or project.session_id != session
        or external_review.get()
        or current_native.get()
    ):
        yield {}
        return
    schemas = [s for s in registry.schemas() if s["function"]["name"] == TOOL]
    if not schemas or await asyncio.to_thread(
        _already_offered, getattr(rpc, "codex_home", None), thread
    ):
        yield {}
        return

    async def execute(name: str, arguments: dict) -> dict:
        if name != TOOL or not isinstance(arguments, dict):
            return {"isError": True, "content": [{"type": "text", "text": "Unknown planner call"}]}
        call = ToolCall.model_validate(
            {
                "id": str(uuid4()),
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)},
            }
        )
        result = await registry.execute(call, ToolContext(session, run))
        return {
            "isError": not result.success,
            "content": [{"type": "text", "text": json.dumps(result.result, ensure_ascii=False)}],
        }

    async with mcp_bridge.PlatformMCPBridge(schemas, execute) as bridge:
        # The registry enforces the same project grant and argument checks as a dynamic call.
        # Never use the project directory on sys.path or change the user's MCP configuration.
        yield {
            f"mcp_servers.chem_plan_{uuid4().hex[:12]}": {
                "command": sys.executable,
                "args": ["-I", "-B", "-S", BRIDGE_SCRIPT],
                "env": {"CHEM_MCP_SOCKET": str(bridge.path), "CHEM_MCP_TOKEN": bridge.token},
                "enabled_tools": [TOOL],
                "tools": {TOOL: {"approval_mode": "approve"}},
                "tool_timeout_sec": 180,
            }
        }
