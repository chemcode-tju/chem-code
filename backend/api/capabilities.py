"""Per-workspace capabilities and read-only service status."""

from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from fastapi import APIRouter, Request

from chemistry_agent import __version__
from chemistry_agent.compute.environments.registry import Environments
from chemistry_agent.compute.routes import local_service
from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError


@dataclass(frozen=True, slots=True)
class Capabilities:
    """Lock local-only permissions at startup, but refresh configured hosts on demand."""

    calculation_enabled: bool
    continuation_enabled: bool
    ssh_hosts: tuple[str, ...]
    ssh_root: Path | None

    @classmethod
    def from_settings(cls, settings: Settings) -> "Capabilities":
        local = settings.automation_enabled and not settings.auth_enabled
        return cls(
            calculation_enabled=local,
            continuation_enabled=local and settings.platform_agent_enabled,
            ssh_hosts=settings.allowed_ssh_hosts,
            ssh_root=settings.platform_path if local else None,
        )

    def available_hosts(self) -> tuple[str, ...]:
        if self.ssh_root is None:
            return self.ssh_hosts
        return tuple(Environments(self.ssh_root).available_hosts(self.ssh_hosts))


router = APIRouter()


@router.get("/health", tags=["service"])
async def health(request: Request, session_id: UUID | None = None):
    settings: Settings = request.app.state.settings
    features: Capabilities = request.app.state.capabilities
    provider = request.app.state.provider
    _, configuration = provider.configuration()
    try:
        local_service(request)
        local_shell_access = True
    except AgentError:
        local_shell_access = False
    backend = "builtin"
    identifier = str(session_id) if session_id else None
    if local_shell_access:
        if identifier:
            await request.app.state.store.require_session(identifier, request.state.user_id)
        binding = await request.app.state.agent_backends.binding(identifier)
        backend = binding["backend"]
    if settings.auth_enabled and not request.state.user:
        ready = False
    elif backend != "builtin":
        ready = await request.app.state.agent_backends.ready(identifier)
    else:
        ready = await provider.ready()
    return {
        "agent_backend": backend,
        "status": "ok",
        "version": __version__,
        "model_configured": ready,
        "model": ("本地 " + request.app.state.agent_backends.descriptors[backend][0])
        if backend != "builtin"
        else configuration.model or "ChatGPT",
        "provider": backend if backend != "builtin" else configuration.provider,
        "thinking": configuration.thinking,
        "context_window_tokens": settings.context_window_tokens,
        "context_input_budget_tokens": settings.context_input_budget,
        "context_recent_turns": settings.context_recent_turns,
        "automation_enabled": features.calculation_enabled,
        "chat_branches": True,
        "chat_tools": True,
        "ssh_terminal": local_shell_access,
        "queue_monitor_enabled": features.calculation_enabled and local_shell_access,
        "continuation_enabled": features.continuation_enabled and local_shell_access,
        "ssh_hosts": features.available_hosts() if local_shell_access else (),
    }
