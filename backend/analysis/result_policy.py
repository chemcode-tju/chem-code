"""Project-specific rules for collecting terminal job results, independent of chat bindings."""

from __future__ import annotations

import hashlib
import json
import time
from typing import TYPE_CHECKING, Any, Literal

from pydantic import Field, field_validator, model_validator

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.compute.models import StrictModel
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects.locations import agent_settings

if TYPE_CHECKING:
    from chemistry_agent.storage.store import Store


class AnalysisChoice(StrictModel):
    backend: Literal["builtin", "codex", "antigravity"]
    instance_id: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
    model: str = Field(min_length=1, max_length=160, pattern=r"^[^\x00-\x20\x7f]+$")


class CollectionPolicy(StrictModel):
    enabled: bool = Field(default=False, strict=True)
    mode: Literal["lead", "custom", "local"] = "lead"
    choice: AnalysisChoice | None = None
    patterns: list[str] = Field(default_factory=list, max_length=16)
    focus: str = Field(default="", max_length=500)

    @field_validator("patterns")
    @classmethod
    def checked_paths(cls, patterns: list[str]) -> list[str]:
        from chemistry_agent.analysis.result_fetch import validate_patterns

        return list(validate_patterns(patterns))

    @field_validator("focus")
    @classmethod
    def checked_focus(cls, focus: str) -> str:
        if any(not char.isprintable() and char not in "\n\r\t" for char in focus):
            raise ValueError("解读重点包含无效字符。")
        return focus.strip()

    @model_validator(mode="after")
    def selected(self) -> CollectionPolicy:
        if (self.mode == "custom") != bool(self.choice):
            raise ValueError("指定模型时请同时选择本机 Agent 和模型。")
        return self


def public_settings(raw: str | None) -> dict:
    return json.loads(raw) if raw else CollectionPolicy().model_dump()


async def target(
    state: Any, choice: AnalysisChoice, *, scope: ModelScope | None = None
) -> tuple[BackendSettings, str]:
    """Bind the selected local instance and destination. Never save secrets or an executable."""
    agents = state.agent_backends
    backend, config, _ = agent_settings(
        agents.hosting, await agents.settings(), choice.instance_id, choice.model
    )
    if backend != choice.backend or config.host_id != "local":
        raise AgentError("result_model_local", "分析模型需要选用已启用的本机 Agent。", 422)
    if backend == "builtin":
        token = current_model_scope.set(scope or ModelScope(None))
        try:
            _, provider = state.provider.configuration()
            destination = (provider.provider, provider.base_url)
        finally:
            current_model_scope.reset(token)
    else:
        destination = (backend, getattr(config, f"{backend}_executable"))
    key = json.dumps([choice.instance_id, *destination], ensure_ascii=False)
    return config, hashlib.sha256(key.encode()).hexdigest()


async def save_policy(store: Store, project: str, policy: CollectionPolicy, boundary: str) -> None:
    """Caller owns the continuation revision transaction. Never opt into past terminal jobs."""
    old = await store._one(
        "SELECT options,since FROM result_policies WHERE project_id=?", (project,)
    )
    since = old["since"] if old and public_settings(old["options"])["enabled"] else time.time()
    await store.db.execute(
        "INSERT INTO result_policies(project_id,options,since,boundary) VALUES(?,?,?,?) "
        "ON CONFLICT(project_id) DO UPDATE SET options=excluded.options,since=excluded.since,"
        "boundary=excluded.boundary",
        (project, policy.model_dump_json(), since, boundary),
    )
