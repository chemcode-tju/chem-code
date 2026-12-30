"""Local structure validation; retired engine requests cannot execute jobs."""

import asyncio
from typing import Any

from chemistry_agent.core.config import Settings
from chemistry_agent.core.errors import AgentError


def _validate_geometry(action: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Load ASE in the same worker that performs the first validation."""
    from chemistry_agent.compute import structure_inputs

    if action == "validate_structure":
        return structure_inputs.validate_structure(payload)
    return structure_inputs.validate_structure_file(payload)


class AutomationService:
    """Keep artifact validation independent of any workflow-engine installation."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    async def call(self, action: str, payload: dict | None = None) -> dict[str, Any]:
        if action in {"validate_structure", "validate_structure_file"}:
            return await asyncio.to_thread(_validate_geometry, action, payload or {})
        raise AgentError(
            "legacy_backend_removed",
            "旧执行后端已移除；历史记录仍保留。新计算请使用当前 SSH/Slurm 平台。",
            410,
        )
