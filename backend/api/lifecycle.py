"""Workspace resources, background services and graceful shutdown."""

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from weakref import WeakValueDictionary

import httpx
from fastapi import FastAPI

from chemistry_agent.agents.adapters.service import BackendRouter
from chemistry_agent.agents.agent import (
    AUTOMATION_PROMPT,
    MEMORY_PROMPT,
    SYSTEM_PROMPT,
    ChemistryAgent,
)
from chemistry_agent.agents.model_runtime import ProviderRouter
from chemistry_agent.agents.tools import ToolRegistry
from chemistry_agent.api.capabilities import Capabilities
from chemistry_agent.api.chat import chat
from chemistry_agent.compute.execution.lease import RuntimeLease
from chemistry_agent.compute.hosts.registry import Hosting
from chemistry_agent.compute.slurm.job_history import JobHistory
from chemistry_agent.conversations.calculations import CalculationChat
from chemistry_agent.conversations.chat_queue import ChatQueue
from chemistry_agent.conversations.context import ContextManager
from chemistry_agent.core.auth import AuthManager
from chemistry_agent.core.config import Settings
from chemistry_agent.core.tokens import TokenCounter
from chemistry_agent.knowledge.service import KNOWLEDGE_PROMPT, Knowledge
from chemistry_agent.monitoring.continuation import Continuation
from chemistry_agent.monitoring.monitor_policy import load_timing
from chemistry_agent.monitoring.monitor_schedules import scheduler
from chemistry_agent.projects.reports import ProjectService
from chemistry_agent.storage.filesystems.connections import BrowserConnections
from chemistry_agent.storage.store import Store
from chemistry_agent.storage.workspace_files import WorkspaceFiles


def _system_prompt(settings: Settings, calculation_enabled: bool) -> str:
    prompt = SYSTEM_PROMPT
    if calculation_enabled:
        prompt += AUTOMATION_PROMPT
    if settings.research_memory_enabled:
        if not settings.auth_enabled:
            prompt += KNOWLEDGE_PROMPT
        prompt += MEMORY_PROMPT
    return prompt


PrepareLocal = Callable[[BackendRouter, ProviderRouter], Awaitable[None]]


async def _prepare_agent(
    app: FastAPI, workers: AsyncExitStack, prepare_local: PrepareLocal | None
) -> None:
    """Wire agent backends, their shared prompt, context, and workspace files."""
    state = app.state
    settings: Settings = state.settings
    store: Store = state.store
    provider: ProviderRouter = state.provider
    registry: ToolRegistry = state.registry
    root = settings.database_path.parent / "agent-workspaces"
    state.knowledge = Knowledge(
        store, settings.platform_path, root, allowed_hosts=settings.allowed_ssh_hosts
    )
    workers.push_async_callback(state.knowledge.sync.close)
    await state.knowledge.sync.initialize()
    state.workspace_files = WorkspaceFiles(store, root)
    await state.workspace_files.initialize()
    state.calculation_chat.attachment_store = store
    state.auth = AuthManager(settings, store)

    counter = await asyncio.to_thread(TokenCounter, settings.tokenizer_path)
    prompt = _system_prompt(settings, state.capabilities.calculation_enabled)
    manager = ContextManager(settings, provider, store, counter, prompt, registry.schemas())
    manager.project_tools = registry.schemas
    state.agent = ChemistryAgent(provider, registry, settings.max_tool_rounds, manager)
    backends = BackendRouter(store, state.agent, registry, root, prompt)
    state.agent_backends = backends
    workers.push_async_callback(backends.context.close)
    backends.hosting = Hosting(settings.platform_path, settings.allowed_ssh_hosts)
    await backends.initialize()
    if prepare_local and not settings.auth_enabled:
        await prepare_local(backends, provider)
    backends.workspace_files = state.workspace_files
    state.workspace_files.sync_remote = backends.sync_workspace
    state.context_manager = manager


async def _recover_workspace(app: FastAPI, workers: AsyncExitStack) -> None:
    """Restore receipts after starting the plan executor, before consuming new events."""
    state = app.state
    settings: Settings = state.settings
    features: Capabilities = state.capabilities
    calculation_chat: CalculationChat = state.calculation_chat
    plans = calculation_chat.plans
    state.chat_queue = ChatQueue(state.store, chat, state.provider)
    workers.push_async_callback(state.chat_queue.close)
    state.project_service = ProjectService(app)
    state.continuation = Continuation(state) if features.continuation_enabled else None
    # Keep historical event records readable without starting a second monitor.
    state.task_monitor = None
    calculation_chat.monitor = None
    async with state.store.lock:
        timing = await load_timing(state.store)
    plans.timing = timing
    wake = getattr(state, "desktop_wake", None)
    background = bool(wake and wake.background)
    plans.desktop_wake = wake
    if features.calculation_enabled:
        plans.start(
            state.store,
            state.agent_backends if features.continuation_enabled else None,
            state.provider if features.continuation_enabled else None,
        )
    await state.chat_queue.recover(app)
    state.browser_connections = BrowserConnections(settings.platform_path)
    workers.push_async_callback(state.browser_connections.close)
    state.job_history = JobHistory(plans.slurm)
    workers.push_async_callback(state.job_history.close)
    state.job_history.set_interval(timing.history_seconds)
    if features.calculation_enabled and not background:
        state.job_history.start()
    if settings.research_memory_enabled and not background:
        state.knowledge.sync.start()


@asynccontextmanager
async def workspace_lifespan(
    app: FastAPI,
    *,
    transport: httpx.AsyncBaseTransport | None,
    prepare_local: PrepareLocal | None,
) -> AsyncIterator[None]:
    """Retain the writer lease until workers stop and their final checkpoint is saved."""
    state = app.state
    settings: Settings = state.settings
    features: Capabilities = state.capabilities
    async with AsyncExitStack() as resources:
        if features.calculation_enabled:
            resources.enter_context(RuntimeLease(settings))
        state.store = await Store.open(settings.database_path)
        resources.push_async_callback(state.store.close)
        state.store.research_memory_enabled = settings.research_memory_enabled
        state.provider = ProviderRouter(settings, transport=transport)
        resources.push_async_callback(state.provider.close)
        state.title_locks = WeakValueDictionary()

        # Reverse registration order keeps plans alive until chat and results drain.
        # Each callback also runs on a partial startup or if another close fails.
        async with AsyncExitStack() as workers:
            workers.push_async_callback(state.calculation_chat.plans.close)
            await _prepare_agent(app, workers, prepare_local)
            await _recover_workspace(app, workers)
            workers.push_async_callback(state.project_service.close)
            state.project_service.start()
            if state.continuation:
                # Stop dispatch first. Checkpoint only after plans settle, before closing storage.
                resources.push_async_callback(state.continuation.close)
                workers.push_async_callback(state.continuation.stop)
                state.continuation.start()
            async with scheduler(app, features.continuation_enabled):
                yield
