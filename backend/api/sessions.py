"""Conversation history, context management and run details."""

import asyncio
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse

from chemistry_agent.agents.agent import (
    RunProgress,
)
from chemistry_agent.compute.routes import local_service
from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import (
    RunDetail,
    SessionCreate,
    SessionDetail,
    SessionSummary,
)
from chemistry_agent.projects.dispatch import (
    local_request,
    session_project,
)

router = APIRouter()


@router.post("/sessions", response_model=SessionSummary, status_code=201, tags=["sessions"])
async def create_session(body: SessionCreate, request: Request):
    session = await request.app.state.store.create_session(body.title, request.state.user_id)
    await request.app.state.agent_backends.binding(session["id"], create=True)
    return session


@router.get("/sessions", response_model=list[SessionSummary], tags=["sessions"])
async def list_sessions(
    request: Request,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    ids: Annotated[list[UUID] | None, Query(max_length=100)] = None,
):
    return await request.app.state.store.list_sessions(
        limit, offset, request.state.user_id, ids=[str(item) for item in ids] if ids else None
    )


@router.get("/sessions/{session_id}", response_model=SessionDetail, tags=["sessions"])
async def get_session(session_id: UUID, request: Request):
    return await request.app.state.store.get_session(str(session_id), request.state.user_id)


@router.get("/sessions/{session_id}/runs", response_model=list[RunDetail], tags=["runs"])
async def list_runs(
    session_id: UUID,
    request: Request,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    compact: bool = False,
):
    return await request.app.state.store.list_runs(
        str(session_id), limit, offset, request.state.user_id, compact=compact
    )


@router.get("/sessions/{session_id}/context", tags=["sessions"])
async def context_status(session_id: UUID, request: Request):
    settings: Settings = request.app.state.settings
    store = request.app.state.store
    async with store.lock:
        owned = await store._one(
            "SELECT id FROM sessions WHERE id=? AND owner_id IS ?",
            (str(session_id), request.state.user_id),
        )
    if owned is None:
        raise AgentError("session_not_found", "会话不存在。", 404)
    binding = await request.app.state.agent_backends.binding(str(session_id))
    if binding["backend"] != "builtin":
        return await request.app.state.agent_backends.context.snapshot(str(session_id), binding)
    session = await store.get_session(str(session_id), request.state.user_id)
    memory = await store.get_context_memory(str(session_id))
    manager = request.app.state.context_manager
    provider = request.app.state.provider
    _, configuration = provider.configuration()
    model = await store.get_session_model(
        str(session_id), request.state.user_id, configuration.provider, configuration.base_url
    )
    provider.select_model(model)
    budget = await manager.window() - settings.deepseek_max_tokens
    async with session_project(
        store, str(session_id), request.state.user_id, local_request(request)
    ):
        wire, compacted = manager._wire(session["messages"], [], memory, input_budget=budget)
        estimated = manager.counter.request_tokens(wire, manager.tools)
    return {
        **memory.model_dump(),
        "original_messages": len(session["messages"]),
        "estimated_input_tokens": estimated,
        "input_budget_tokens": budget,
        "trigger_tokens": int(budget * settings.context_trigger_ratio),
        "recent_turns": settings.context_recent_turns,
        "compacted_tool_results": compacted,
        "tokenizer": manager.counter.method,
    }


@router.post("/sessions/{session_id}/context/refresh", status_code=202, tags=["sessions"])
async def refresh_native_context(session_id: UUID, request: Request, operation_id: UUID):
    local_service(request)
    await request.app.state.store.get_session(str(session_id), request.state.user_id)
    return await request.app.state.agent_backends.context.start(
        str(session_id), request.state.user_id, "refresh", str(operation_id)
    )


@router.post("/sessions/{session_id}/context/compact", tags=["sessions"])
async def compact_context(session_id: UUID, request: Request, operation_id: UUID | None = None):
    await request.app.state.store.get_session(str(session_id), request.state.user_id)
    binding = await request.app.state.agent_backends.binding(str(session_id))
    if binding["backend"] != "builtin":
        local_service(request)
        return JSONResponse(
            status_code=202,
            content=await request.app.state.agent_backends.context.start(
                str(session_id), request.state.user_id, "compact", str(operation_id or uuid4())
            ),
        )
    settings: Settings = request.app.state.settings
    if request.app.state.capabilities.calculation_enabled:
        local_service(request)
    provider = request.app.state.provider
    _, configuration = provider.configuration()
    model = await request.app.state.store.get_session_model(
        str(session_id), request.state.user_id, configuration.provider, configuration.base_url
    )
    provider.select_model(model)
    if not await provider.ready():
        raise AgentError("model_not_configured", "请先配置模型以生成历史摘要。", 503)
    store = request.app.state.store
    run_id, history = await store.begin_run(str(session_id), request.state.user_id)
    request.state.run_id, request.state.session_id = run_id, str(session_id)
    progress = RunProgress()
    progress.context.manual_compaction = True
    try:
        async with (
            asyncio.timeout(settings.run_timeout_seconds),
            session_project(store, str(session_id), request.state.user_id, local_request(request)),
        ):
            await request.app.state.context_manager.prepare(
                history, len(history), str(session_id), run_id, progress, force=True
            )
        await store.complete_run(
            str(session_id),
            run_id,
            [],
            "历史压缩完成；原始对话和计算产物完整保留。",
            [],
            progress.usage,
            context=progress.context,
        )
    except BaseException:
        await store.fail_run(
            str(session_id),
            run_id,
            "context_compaction_failed",
            tool_calls=[],
            usage=progress.current_usage,
            context=progress.context,
        )
        raise
    return {
        "run_id": run_id,
        "context": progress.context.model_dump(),
        "memory": (await store.get_context_memory(str(session_id))).model_dump(),
    }


@router.get("/runs/{run_id}", response_model=RunDetail, tags=["runs"])
async def get_run(run_id: UUID, request: Request):
    return await request.app.state.store.get_run(str(run_id), request.state.user_id)
