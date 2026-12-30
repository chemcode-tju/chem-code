"""Optional one-shot interpretation of bounded, typed measurements. No chat or tool dispatch."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID, uuid5

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.adapters.side_chat import native_side_answer
from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.analysis.result_policy import CollectionPolicy, target
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects.locations import require_binding
from chemistry_agent.projects.space_index import _public_text

INSTRUCTIONS = (
    "只读解读这批计算记录，用简短的中文 Markdown 给出主要发现、证据局限和下一步。"
    "注明来源编号、行号、数值和原单位，不把调度终态或误差下降当作科学收敛。"
    "仅依据给定数据。不要运行命令、使用工具、读取外部内容或生成链接。"
)


@dataclass(frozen=True)
class Interpreter:
    backend: str
    config: BackendSettings
    model: str
    scope: ModelScope | None = field(default=None, repr=False, compare=False)

    @property
    def label(self) -> str:
        return self.model or f"{self.backend} 默认模型"


async def resolve(state: Any, lead: str, rules: CollectionPolicy, boundary: str) -> Interpreter:
    """Revalidate the saved target; a missing service never selects a different one."""
    scope = ModelScope(None)
    if rules.mode == "custom" and rules.choice:
        config, current = await target(state, rules.choice, scope=scope)
        if not boundary or current != boundary:
            raise AgentError("result_target_changed", "分析服务已变化，请重新确认解读设置。", 409)
        return Interpreter(rules.choice.backend, config, rules.choice.model, scope)
    if rules.mode != "lead":
        raise AgentError("result_model_off", "已关闭模型解读。", 409)
    router = state.agent_backends
    binding = await router.binding(lead)
    backend = binding["backend"]
    config = BackendSettings.model_validate_json(binding["config"])
    if config.host_id != "local" or backend not in {"codex", "antigravity", "builtin"}:
        raise AgentError("result_model_local", "请为解读单独选用本机 Agent。", 409)
    require_binding(router.hosting, backend, config)
    if backend == "builtin":
        token = current_model_scope.set(scope)
        try:
            _, provider = state.provider.configuration()
            model = await state.store.get_session_model(
                lead, None, provider.provider, provider.base_url
            )
            return Interpreter(backend, config, model or provider.model, scope)
        finally:
            current_model_scope.reset(token)
    return Interpreter(backend, config, getattr(config, f"{backend}_model"))


async def interpret(
    state: Any, item: dict, interpreter: Interpreter, evidence: str, focus: str
) -> str:
    """Never pass a remote log, filename, account, raw prompt history or SSH directory."""
    content = json.dumps(
        {"focus": focus, "scheduler_state": item["state"], "measurements": json.loads(evidence)},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    messages = [
        {"role": "system", "content": INSTRUCTIONS},
        {"role": "user", "content": content},
    ]
    # The provider must stay on the exact destination checked at resolution,
    # even if the user changes the global endpoint during the receipt write.
    token = current_model_scope.set(interpreter.scope or ModelScope(None))
    try:
        async with asyncio.timeout(min(120, state.settings.run_timeout_seconds)):
            if interpreter.backend == "builtin":
                provider = state.provider
                if not await provider.ready():
                    raise AgentError("result_model_missing", "请检查分析模型连接。", 409)
                provider.select_model(interpreter.model or None)
                if state.context_manager.counter.request_tokens(messages, []) > (
                    state.settings.context_input_budget
                ):
                    raise AgentError("result_model_length", "分析证据超出上下文长度。", 422)
                response = await provider.complete(messages, [], allow_tools=False)
                raw = response.message.content if not response.message.tool_calls else None
            else:
                config = interpreter.config.model_copy(
                    update={
                        "workspace_id": "",
                        "working_directory": "",
                        "workspace_path": "",
                        "permission_mode": "user",
                        "codex_sandbox": "workspace-write",
                        "codex_effort": "",
                        "antigravity_effort": "",
                        f"{interpreter.backend}_model": interpreter.model,
                    }
                )
                session = str(uuid5(UUID(item["key"]), f"results-{interpreter.backend}"))
                raw = await native_side_answer(
                    state.agent_backends,
                    interpreter.backend,
                    config,
                    session,
                    content,
                    instructions=INSTRUCTIONS,
                )
            text = _public_text(raw[:12000]) if isinstance(raw, str) else ""
            if not text or "\x00" in text:
                raise AgentError("result_model_empty", "分析模型未返回有效正文。", 502)
            if len(raw) > 12000:
                text += "\n\n（已截取解读前 12000 字符）"
            return text
    finally:
        current_model_scope.reset(token)
