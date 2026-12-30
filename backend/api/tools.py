"""Build just the authorized tool set for a workspace and expose its HTTP API."""

import json
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import Field

from chemistry_agent.agents.adapters.handoff import HandoffInput, handoff
from chemistry_agent.agents.provider import ToolCall
from chemistry_agent.agents.runtime.search import web_search_tool
from chemistry_agent.agents.runtime.shell import remote_shell_tool
from chemistry_agent.agents.tools import Tool, ToolRegistry
from chemistry_agent.api.capabilities import Capabilities
from chemistry_agent.conversations.calculations import CalculationChat
from chemistry_agent.conversations.user_questions import QUESTION_TOOL
from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import (
    StrictModel,
    ToolExecution,
)
from chemistry_agent.knowledge.memory.tools import memory_tools
from chemistry_agent.knowledge.tools import knowledge_tools
from chemistry_agent.monitoring.batch_tools import milestone_tool
from chemistry_agent.projects.dispatch import (
    project_tools,
)
from chemistry_agent.projects.files import project_files_tool
from chemistry_agent.projects.library import library_tool
from chemistry_agent.projects.locations import agents_tool
from chemistry_agent.projects.messages import message_tools
from chemistry_agent.storage.workspace_files import workspace_tools


class ToolRequest(StrictModel):
    arguments: dict[str, Any] = Field(default_factory=dict)


def create_registry(app: FastAPI) -> ToolRegistry:
    features: Capabilities = app.state.capabilities
    settings: Settings = app.state.settings
    calculation_chat: CalculationChat = app.state.calculation_chat
    extras = calculation_chat.tools() if features.calculation_enabled else []
    extras.append(QUESTION_TOOL)
    extras.extend(project_tools(lambda: app.state))
    if features.continuation_enabled:
        extras.append(milestone_tool(lambda: app.state))
    extras.append(agents_tool(lambda: app.state))
    extras.append(project_files_tool(lambda: app.state))
    extras.extend(message_tools(lambda: app.state))
    extras.append(library_tool(lambda: app.state))
    if not settings.auth_enabled:
        extras.append(
            Tool(
                "group_handoff",
                "Transfer this assignment to another team member, then end your turn.",
                HandoffInput,
                handoff,
            )
        )
    extras.extend(workspace_tools(lambda: app.state.workspace_files))
    if settings.research_memory_enabled and not settings.auth_enabled:
        extras.extend(
            knowledge_tools(
                lambda: app.state.knowledge,
                lambda session: app.state.agent_backends.workspace_directory(session),
            )
        )
    if settings.research_memory_enabled:
        extras.extend(memory_tools(lambda: app.state.store))
    if settings.web_search_enabled:
        extras.append(web_search_tool(settings.search_endpoint))
    if features.ssh_hosts or features.calculation_enabled:
        extras.append(remote_shell_tool(features.ssh_hosts, features.ssh_root))
    return ToolRegistry(extras)


router = APIRouter()


@router.get("/tools", tags=["tools"])
async def tools(request: Request):
    return request.app.state.registry.schemas()


@router.post("/tools/{name}/invoke", response_model=ToolExecution, tags=["tools"])
async def invoke_tool(name: str, body: ToolRequest, request: Request):
    registry: ToolRegistry = request.app.state.registry
    if name not in registry.tools:
        raise AgentError("tool_not_found", "工具不存在。", 404)
    call = ToolCall.model_validate(
        {
            "id": str(uuid4()),
            "type": "function",
            "function": {
                "name": name,
                "arguments": json.dumps(body.arguments, ensure_ascii=False),
            },
        }
    )
    result = await registry.execute(call)
    if not result.success:
        return JSONResponse(status_code=422, content=result.model_dump())
    return result
