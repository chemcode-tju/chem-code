"""Compose the local-first service. No database or workers start at import time."""

from functools import partial
from pathlib import Path

import httpx
from fastapi import FastAPI

from chemistry_agent import WEB_DIRECTORY, __version__
from chemistry_agent.agents.adapters.routes import router as backend_router
from chemistry_agent.api.access import configure_access
from chemistry_agent.api.assets import WorkspaceAssets
from chemistry_agent.api.capabilities import Capabilities
from chemistry_agent.api.capabilities import router as capabilities_router
from chemistry_agent.api.chat import router as chat_router
from chemistry_agent.api.lifecycle import PrepareLocal, workspace_lifespan
from chemistry_agent.api.model_routes import router as model_router
from chemistry_agent.api.pages import register_pages
from chemistry_agent.api.sessions import router as sessions_router
from chemistry_agent.api.tools import create_registry
from chemistry_agent.api.tools import router as tools_router
from chemistry_agent.compute.environments.routes import router as environments_router
from chemistry_agent.compute.execution.routes import router as platform_router
from chemistry_agent.compute.hosts.routes import router as hosting_router
from chemistry_agent.compute.hosts.terminal import router as terminal_router
from chemistry_agent.compute.routes import router as automation_router
from chemistry_agent.compute.service import AutomationService
from chemistry_agent.compute.slurm.queue_browser import router as queue_router
from chemistry_agent.compute.ssh.ssh_routes import router as ssh_router
from chemistry_agent.compute.structures import router as structures_router
from chemistry_agent.conversations.calculation_routes import router as calculation_chat_router
from chemistry_agent.conversations.calculations import CalculationChat
from chemistry_agent.conversations.chat_branch import router as chat_branch_router
from chemistry_agent.conversations.chat_library import router as chat_library_router
from chemistry_agent.conversations.conversation_search import router as search_router
from chemistry_agent.conversations.guidance import router as guidance_router
from chemistry_agent.conversations.session_titles import router as titles_router
from chemistry_agent.conversations.workspace_chat import router as workspace_chat_router
from chemistry_agent.core.config import Settings
from chemistry_agent.knowledge.mcp import router as knowledge_mcp_router
from chemistry_agent.knowledge.memory.routes import router as memory_router
from chemistry_agent.knowledge.research import router as research_router
from chemistry_agent.knowledge.routes import router as knowledge_router
from chemistry_agent.monitoring.continuation_routes import router as continuation_router
from chemistry_agent.monitoring.monitor_schedules import router as monitor_wake_router
from chemistry_agent.projects.dispatch import router as project_router
from chemistry_agent.projects.messages import router as project_messages_router
from chemistry_agent.projects.service import router as projects_router
from chemistry_agent.projects.space import router as project_space_router
from chemistry_agent.projects.space_directory import router as project_directory_router
from chemistry_agent.storage.attachments import router as attachments_router
from chemistry_agent.storage.file_browser import router as file_browser_router
from chemistry_agent.storage.workspace_files import router as workspace_router


def create_app(
    settings: Settings | None = None,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    prepare_local: PrepareLocal | None = None,
    web_directory: Path = WEB_DIRECTORY,
) -> FastAPI:
    settings = settings or Settings()
    automation = AutomationService(settings)
    calculation_chat = CalculationChat(automation)
    app = FastAPI(
        title="Chem Code",
        version=__version__,
        lifespan=partial(workspace_lifespan, transport=transport, prepare_local=prepare_local),
        description="Chem Code 计算化学与材料研究工作空间。",
    )
    app.state.web_directory = web_directory
    assets = WorkspaceAssets(web_directory)
    app.mount("/assets", assets, name="assets")
    app.state.settings = settings
    app.state.automation = automation
    app.state.calculation_chat = calculation_chat
    app.state.platform = calculation_chat.plans.platform
    app.state.capabilities = Capabilities.from_settings(settings)
    app.state.registry = create_registry(app)

    app.include_router(chat_branch_router)
    app.include_router(chat_library_router)
    app.include_router(search_router)
    app.include_router(model_router)
    app.include_router(backend_router)
    app.include_router(projects_router)
    app.include_router(project_space_router)
    app.include_router(project_directory_router)
    app.include_router(project_router)
    app.include_router(project_messages_router)
    app.include_router(memory_router)
    app.include_router(titles_router)
    app.include_router(attachments_router)
    app.include_router(workspace_router)
    app.include_router(file_browser_router)
    app.include_router(guidance_router)
    app.include_router(workspace_chat_router)
    app.include_router(research_router)
    app.include_router(terminal_router)
    app.include_router(hosting_router)
    app.include_router(structures_router)

    app.include_router(monitor_wake_router)
    app.include_router(continuation_router)
    app.include_router(queue_router)
    app.include_router(automation_router)
    app.include_router(ssh_router)
    app.include_router(calculation_chat_router)
    app.include_router(platform_router)
    app.include_router(knowledge_router)
    app.include_router(knowledge_mcp_router)
    app.include_router(environments_router)

    configure_access(app, settings)
    register_pages(app, assets)
    app.include_router(capabilities_router)
    app.include_router(tools_router)
    app.include_router(sessions_router)
    app.include_router(chat_router)
    return app
