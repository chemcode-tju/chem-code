"""The desktop can recover from a failed boot without leaving a second writer or executor."""

from collections.abc import Callable

import pytest
from fastapi import FastAPI

from chemistry_agent.api import create_app
from chemistry_agent.compute.slurm.job_history import JobHistory
from chemistry_agent.conversations.chat_queue import ChatQueue
from chemistry_agent.core.config import Settings


def _desktop_settings(settings_factory: Callable[..., Settings]) -> Settings:
    return settings_factory(
        automation_enabled=True,
        research_memory_enabled=False,
        platform_agent_enabled=False,
        web_search_enabled=False,
    )


async def _restart(settings: Settings) -> None:
    """Reopen the very same database and computation directory, not an empty replacement."""
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        assert app.state.store.process_lock.is_locked
        assert not app.state.chat_queue.closing
    assert not app.state.store.process_lock.is_locked


@pytest.mark.asyncio
async def test_recovery_failure_closes_started_executor(
    settings_factory: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = _desktop_settings(settings_factory)
    app = create_app(settings)

    async def fail_recovery(queue: ChatQueue, runtime: FastAPI) -> None:
        assert runtime.state.calculation_chat.plans.task is not None
        raise RuntimeError("interrupted recovery")

    with monkeypatch.context() as patch:
        patch.setattr(ChatQueue, "recover", fail_recovery)
        with pytest.raises(RuntimeError, match="interrupted recovery"):
            async with app.router.lifespan_context(app):
                pytest.fail("failed startup must not serve requests")
    assert app.state.chat_queue.closing
    assert app.state.calculation_chat.plans.task.done()
    assert not app.state.store.process_lock.is_locked
    await _restart(settings)


@pytest.mark.asyncio
async def test_close_failure_does_not_skip_other_resources(
    settings_factory: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = _desktop_settings(settings_factory)
    app = create_app(settings)
    close = JobHistory.close

    async def failed_close(history: JobHistory) -> None:
        await close(history)
        raise RuntimeError("failed history close")

    with monkeypatch.context() as patch:
        patch.setattr(JobHistory, "close", failed_close)
        with pytest.raises(RuntimeError, match="failed history close"):
            async with app.router.lifespan_context(app):
                assert app.state.store.process_lock.is_locked
    assert app.state.chat_queue.closing
    assert app.state.calculation_chat.plans.task.done()
    assert not app.state.store.process_lock.is_locked
    await _restart(settings)
