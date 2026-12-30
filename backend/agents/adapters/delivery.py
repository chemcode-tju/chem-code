"""Stable delivery receipts: accepting an input and finishing work are separate facts.

Inspired by DSH Super Agent's AgentDelivery/Effects boundaries; no upstream code copied.
"""

import json

import aiosqlite

from chemistry_agent.agents.provider import AssistantMessage
from chemistry_agent.agents.runtime.checkpoint import Checkpoint, current_checkpoint
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import ChatRequest, ContextUsage, TokenUsage, ToolExecution


def recovered_transcript(
    row: aiosqlite.Row,
) -> tuple[list[dict], list[ToolExecution], TokenUsage, ContextUsage]:
    """Recover a completed native turn without reconnecting or reading today's files."""
    record = json.loads(row["result"])
    payload = json.loads(row["payload"]) if row["payload"] is not None else {}
    if not isinstance(payload, dict):
        raise ValueError("Invalid native checkpoint")
    body = ChatRequest.model_validate_json(row["body"])
    if str(body.session_id) != row["session_id"]:
        raise ValueError("Wrong conversation")
    tail = record["tail"]
    calls = [ToolExecution.model_validate(call) for call in record["calls"]]
    if (
        not isinstance(tail, list)
        or len(tail) != 2 * len(calls) + 1
        or tail[-1]["role"] != "assistant"
        or tail[-1].get("tool_calls")
        or not isinstance(tail[-1]["content"], str)
        or not tail[-1]["content"].strip()
    ):
        raise ValueError("Incomplete native result")
    # Both native adapters persist one adjacent assistant/tool pair per call.
    # Never put dangling tool calls in the history of a resumed conversation.
    for index, call in enumerate(calls):
        message = AssistantMessage.model_validate(tail[2 * index])
        result = tail[2 * index + 1]
        if (
            len(message.tool_calls) != 1
            or message.tool_calls[0].id != call.call_id
            or message.tool_calls[0].function.name != call.name
            or result.get("role") != "tool"
            or result.get("tool_call_id") != call.call_id
            or not isinstance(result.get("content"), str)
        ):
            raise ValueError("Inconsistent native tool result")
    if not row["wake"]:
        # Legacy plain messages need only the request body. A newer checkpoint
        # also captures attachment excerpts as the Agent originally saw them.
        text = payload.get("native_input", body.message)
        if not isinstance(text, str):
            raise ValueError("Invalid native input")
        tail = [{"role": "user", "content": text}, *tail]
    return (
        tail,
        calls,
        TokenUsage.model_validate(payload.get("native_usage", {})),
        ContextUsage.model_validate(payload.get("native_context", {})),
    )


class BackendDeliveries:
    def __init__(self, store) -> None:
        self.store = store

    async def initialize(self) -> None:
        await self.store.db.execute(
            "CREATE TABLE IF NOT EXISTS backend_deliveries "
            "(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, backend TEXT NOT NULL, "
            "run_id TEXT NOT NULL, state TEXT NOT NULL, result TEXT)"
        )

    async def restore_completed(self) -> None:
        """Close the gap between native delivery and transcript commits on startup."""
        tables = await self.store._one(
            "SELECT count(*) n FROM sqlite_master WHERE type='table' "
            "AND name IN ('backend_deliveries','agent_bindings')"
        )
        if tables["n"] != 2:
            return
        async with self.store.db.execute(
            "SELECT q.session_id,q.run_id,q.body,c.payload,d.result,"
            "EXISTS(SELECT 1 FROM project_messages m WHERE m.wake_request=q.id) wake "
            "FROM chat_requests q JOIN chat_checkpoints c ON c.request_id=q.id "
            "JOIN runs r ON r.id=q.run_id AND r.session_id=q.session_id "
            "JOIN agent_bindings b ON b.session_id=q.session_id "
            "JOIN backend_deliveries d ON d.id='Checkpoint:'||q.id AND d.run_id=q.run_id "
            "AND d.session_id=q.session_id AND d.backend=b.backend "
            "WHERE q.status='running' AND c.phase='tools' AND d.state='completed' "
            "AND r.status IN ('running','cancelled','failed') ORDER BY q.rowid"
        ) as cursor:
            rows = await cursor.fetchall()
        for row in rows:
            try:
                messages, calls, usage, context = recovered_transcript(row)
            except (ValueError, TypeError, KeyError, AttributeError):
                # Incomplete receipts must follow the normal uncertain path.
                continue
            await self.store.complete_run(
                row["session_id"],
                row["run_id"],
                messages,
                messages[-1]["content"],
                calls,
                usage,
                context,
                recovered_native=True,
            )

    async def execute(self, adapter, messages: list[dict], progress, **kwargs) -> dict:
        checkpoint = current_checkpoint.get()
        direct_key = kwargs["run_id"]
        if member := kwargs["binding"].get("member_id"):
            direct_key = f"{direct_key}:{member}:{kwargs['binding']['group_turn']}"
        key = (
            f"{type(checkpoint).__name__}:{checkpoint.identifier}"
            if checkpoint
            else f"run:{direct_key}"
        )
        async with self.store.transaction():
            existing = await self.store._one("SELECT * FROM backend_deliveries WHERE id=?", (key,))
            if existing:
                if existing["session_id"] != kwargs["session_id"]:
                    raise AgentError("delivery_conflict", "消息投递归属冲突。", 409)
                if existing["state"] not in {"completed", "not_sent"}:
                    raise AgentError(
                        "agent_delivery_uncertain",
                        "这条消息已交给外部 Agent，结果待核对，不会重复发送。",
                        409,
                    )
                if existing["state"] == "completed":
                    result = json.loads(existing["result"])
                    return {
                        "messages": [*messages, *result["tail"]],
                        "tool_calls": [ToolExecution.model_validate(c) for c in result["calls"]],
                        "usage": TokenUsage(),
                    }
            await self.store.db.execute(
                "INSERT INTO backend_deliveries VALUES(?,?,?,?,?,NULL) "
                "ON CONFLICT(id) DO UPDATE SET state='started',run_id=excluded.run_id,result=NULL",
                (
                    key,
                    kwargs["session_id"],
                    kwargs["binding"]["backend"],
                    kwargs["run_id"],
                    "started",
                ),
            )
        try:
            result = await adapter.run(messages, progress, **kwargs)
            encoded = json.dumps(
                {
                    "tail": result["messages"][len(messages) :],
                    "calls": [c.model_dump() for c in result["tool_calls"]],
                }
            )
            async with self.store.transaction():
                await self.store.db.execute(
                    "UPDATE backend_deliveries SET state='completed',result=? WHERE id=?",
                    (encoded, key),
                )
                if type(checkpoint) is Checkpoint and messages and messages[-1]["role"] == "user":
                    # This transient data is removed with the checkpoint on success.
                    await self.store.db.execute(
                        "UPDATE chat_checkpoints SET payload=json_set(coalesce(payload,'{}'),"
                        "'$.native_input',?,'$.native_usage',json(?),'$.native_context',json(?)) "
                        "WHERE request_id=? AND phase='tools'",
                        (
                            messages[-1]["content"],
                            result["usage"].model_dump_json(),
                            progress.context.model_dump_json(),
                            checkpoint.identifier,
                        ),
                    )
            return result
        except BaseException as exc:
            async with self.store.transaction():
                await self.store.db.execute(
                    "UPDATE backend_deliveries SET state=?,result=? WHERE id=? AND state='started'",
                    (
                        "not_sent" if getattr(exc, "delivery_not_sent", False) else "uncertain",
                        json.dumps(
                            {
                                "error": {
                                    "code": getattr(exc, "code", type(exc).__name__),
                                    "message": str(exc)[:1000],
                                }
                            }
                        ),
                        key,
                    ),
                )
            if checkpoint and getattr(exc, "delivery_not_sent", False):
                # Native adapters persist a checkpoint before dispatch. Undo only its
                # replay boundary when we can prove no prompt was sent, not its data.
                await checkpoint.save(await checkpoint.load())
            raise
