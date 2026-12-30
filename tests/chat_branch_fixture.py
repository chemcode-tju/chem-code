"""Stdio-only API fixture for the isolated browser test, never a listening service."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from chemistry_agent.api import create_app
from chemistry_agent.core.config import Settings


def seed_session(client: TestClient, db: Path) -> str:
    session = client.post("/sessions", json={"title": "Cu(100) · 势函数验证"}).json()["id"]
    file_id = str(uuid4())
    reference = (
        "\n\n<user_provided_reference>\n"
        + json.dumps({"uploaded_files": [{"id": file_id, "text": "HIDDEN_EXCERPT"}]})
        + "\n</user_provided_reference>"
    )
    answer = "力误差为 **0.046 eV/Å**。仅凭这一数值，尚不能确认势函数适用于未见构型。"
    rows = [
        {"role": "user", "content": "先看验证集的划分" + reference},
        {
            "role": "assistant",
            "content": "HIDDEN_TRACE",
            "tool_calls": [{"id": "example", "function": {"name": "inspect", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "example", "content": '{"a":"HIDDEN_TOOL"}'},
        {"role": "assistant", "content": "按构型分组，避免相邻帧同时进入训练集与验证集。"},
        {"role": "user", "content": "验证集的力误差是多少？"},
        {"role": "assistant", "content": answer, "reasoning_content": "HIDDEN_REASONING"},
        {"role": "user", "content": "这条后续提问不进入分支"},
        {"role": "assistant", "content": answer},
    ]
    with sqlite3.connect(db) as connection:
        connection.executemany(
            "INSERT INTO messages(session_id,payload) VALUES(?,?)",
            ((session, json.dumps(row, ensure_ascii=False)) for row in rows),
        )
    return session


def run(root: Path) -> None:
    settings = Settings(
        _env_file=None,
        auth_enabled=False,
        automation_enabled=False,
        web_search_enabled=False,
        research_memory_enabled=False,
        ssh_hosts="",
        deepseek_api_key="fixture-only",
        deepseek_base_url="https://mock-model.test/v1",
        deepseek_model="deepseek-flash",
        deepseek_thinking=False,
        database_path=root / "test.sqlite3",
        tokenizer_path=root / "no-tokenizer.json",
        platform_path=root / "fixture",
    )
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "mock-model.test"
        messages = json.loads(request.content)["messages"]
        calls.append([m["content"] for m in messages if m["role"] != "system"])
        answer = {"role": "assistant", "content": "继续分析 0.046 eV/Å 对不同覆盖度的影响。"}
        return httpx.Response(200, json={"choices": [{"message": answer, "finish_reason": "stop"}]})

    with TestClient(create_app(settings, transport=httpx.MockTransport(model))) as client:
        source = seed_session(client, settings.database_path)
        print(json.dumps({"id": 0, "source": source}), flush=True)
        for line in sys.stdin:
            request = json.loads(line)
            path = request["path"]
            response = {"id": request["id"], "status": 200}
            if path == "_calls":
                response["json"] = calls
            elif path == "_second":
                response["json"] = seed_session(client, settings.database_path)
            elif path == "_changed":
                with sqlite3.connect(settings.database_path) as connection:
                    connection.execute(
                        "UPDATE sessions SET updated_at='2031-01-01T11:22:33Z' WHERE id=?",
                        (source,),
                    )
                response["json"] = {}
            else:
                allowed = ("/sessions", "/chat/requests", "/health", "/api/chat/activity")
                assert path.startswith((*allowed, "/api/chat-tools/"))
                reply = client.request(request["method"], path, json=request.get("body"))
                response.update(status=reply.status_code, json=reply.json())
            print(json.dumps(response), flush=True)


if __name__ == "__main__":
    with TemporaryDirectory(prefix="branch-test-") as folder:
        run(Path(folder))
