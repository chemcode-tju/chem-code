"""Text-only chat branching. All stores, identities and providers are fixtures."""

import asyncio
import json
import sqlite3
from collections.abc import Callable
from typing import Any
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from chemistry_agent.agents.adapters.antigravity import AntigravityBackend
from chemistry_agent.agents.adapters.codex import CodexBackend
from chemistry_agent.api import create_app
from chemistry_agent.conversations.chat_branch import _excerpt
from chemistry_agent.core.auth import create_user_account
from chemistry_agent.core.config import Settings

Factory = Callable[..., Settings]


class Recorder:
    def __init__(self) -> None:
        self.calls: list[list[dict]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.url.host == "deepseek.test"
        self.calls.append(json.loads(request.content)["messages"])
        answer = {"role": "assistant", "content": f"结果 {len(self.calls)} · 0.046 eV/Å"}
        return httpx.Response(200, json={"choices": [{"message": answer, "finish_reason": "stop"}]})


def local(settings: Settings, model: Recorder) -> TestClient:
    return TestClient(
        create_app(settings, transport=httpx.MockTransport(model)),
        base_url="http://127.0.0.1",
        client=("127.0.0.1", 50000),
    )


def send(client: TestClient, sid: str, text: str) -> str:
    result = client.post("/chat", json={"session_id": sid, "message": text})
    assert result.status_code == 200, result.text
    return result.json()["answer"]


def view(client: TestClient, sid: str, through: int, answer: str) -> dict:
    result = client.post(
        f"/sessions/{sid}/branches/preview", json={"through": through, "answer": answer}
    )
    assert result.status_code == 200, result.text
    return result.json()


def save(preview: dict, through: int) -> dict:
    return {
        "title": "另一思路",
        "revision": preview["revision"],
        "through": through,
        "request_id": str(uuid4()),
    }


def test_branch_middle_is_durable_without_replay(settings_factory: Factory) -> None:
    settings, model = settings_factory(), Recorder()
    with local(settings, model) as client:
        sid = client.post("/sessions", json={"title": "分组验证"}).json()["id"]
        source = f"/sessions/{sid}"
        answer = send(client, sid, "先看 Cu(100)")
        send(client, sid, "再看 CO/Cu(100)")
        before = client.get(source).json()
        preview = view(client, sid, 2, answer)
        assert preview["turns"] == [{"question": "先看 Cu(100)", "answer": answer}]
        assert len(client.get("/sessions").json()) == 1
        body = save(preview, 2)
        created = client.post(source + "/branches", json=body)
        assert created.status_code == 201, created.text
        child = created.json()["id"]
        target = f"/sessions/{child}"
        assert client.post(source + "/branches", json=body).json() == created.json()
        changed = client.post(source + "/branches", json=body | {"title": "另一标题"})
        assert changed.status_code == 409
        assert len(model.calls) == 2
        assert client.get(source).json() == before
        snapshot = client.get(target).json()
        assert snapshot["title"] == body["title"] and not snapshot["title_pending"]
        assert snapshot["messages"] == before["messages"][:2]
        assert client.get(target + "/runs").json() == []
        assert client.get(target + "/chat-requests").json()["requests"] == []
        assert client.get(target + "/branches").json()["source"] == {
            "id": sid,
            "title": "分组验证",
            "through": 2,
        }
        sibling = client.post(source + "/branches", json=save(preview, 2)).json()["id"]
        assert len(client.get(source + "/branches").json()["children"]) == 2
        assert client.get(target + "/branches").json()["siblings"][0]["id"] == sibling
        nested = client.post(target + "/branches", json=save(view(client, child, 2, answer), 2))
        assert nested.status_code == 201
        assert client.get(target + "/branches").json()["children"][0]["id"] == nested.json()["id"]
        assert len(model.calls) == 2
    with local(settings, model) as client:
        send(client, child, "原来的数值是多少？")
        assert len(model.calls) == 3
        outgoing = [item["content"] for item in model.calls[-1] if item["role"] != "system"]
        assert outgoing == ["先看 Cu(100)", answer, "原来的数值是多少？"]
        assert client.get(source).json() == before
        assert len(client.get(target).json()["messages"]) == 4
        assert client.get(target + "/branches").json()["copied"] == 2


def test_redaction_boundaries_and_source_changes(settings_factory: Factory) -> None:
    settings, model = settings_factory(), Recorder()
    with local(settings, model) as client:
        sid = client.post("/sessions", json={}).json()["id"]
        endpoint = f"/sessions/{sid}/branches"
        token = str(uuid4())
        reference = '\n\n<user_provided_reference>\n{"uploaded_files":[{"id":"' + token
        reference += '","text":"hidden-file-excerpt"}]}\n</user_provided_reference>'
        attachments = (
            '\n\n已验证结构附件（用 ID 调用计算工具）：\n[{"name":"CO","id":"' + token + '"}]'
        )
        answer = (
            f"结果 [图](/api/files/{token}) [目录](file:///tmp/{token})\n"
            f"[本地结果](./Cu(100)/{token}) [数据](/tmp/Cu(100)/{token}.csv)\n"
            "[公共数据](https://example.org/api/files/copper)\n\n"
        )
        messages = [
            {"role": "assistant", "content": "hidden-event"},
            {"role": "assistant", "content": "hidden-background"},
            {"role": "user", "content": "问题" + reference + attachments, "guidance": ["补充"]},
            {"role": "assistant", "tool_calls": [{"id": token}], "content": "hidden-call"},
            {"role": "tool", "content": "hidden-tool", "tool_call_id": token},
            {
                "role": "assistant",
                "content": answer,
                "reasoning_content": "hidden-reasoning",
                "group_messages": [{"member_id": token}],
            },
            {"role": "user", "content": "后续"},
            {"role": "assistant", "content": "不复制"},
        ]
        with sqlite3.connect(settings.database_path) as db:
            db.executemany(
                "INSERT INTO messages(session_id,payload,task_event) VALUES(?,?,?)",
                [
                    (sid, json.dumps(m), "continuation:" + token if i == 0 else None)
                    for i, m in enumerate(messages)
                ],
            )
            db.execute(
                "UPDATE agent_bindings SET backend='codex',external_thread_id=?,"
                "config=? WHERE session_id=?",
                (
                    token,
                    json.dumps(
                        {
                            "host_id": "nd3",
                            "working_directory": "/private/" + token,
                            "permission_mode": "full",
                            "monitor_host": "nd3",
                        }
                    ),
                    sid,
                ),
            )
            db.execute("INSERT INTO session_models VALUES (?,?,?,?)", (sid, "test", "test", token))
        for through in [1, 2, 3, 4, 5, 7, 99]:
            result = client.post(endpoint + "/preview", json={"through": through, "answer": answer})
            assert result.status_code == 409
        stale = client.post(endpoint + "/preview", json={"through": 6, "answer": "other"})
        assert stale.status_code == 409
        preview = view(client, sid, 6, answer)
        content = json.dumps(preview, ensure_ascii=False)
        assert token not in content and "hidden-" not in content
        assert all(preview[key] for key in ("references", "links", "skipped"))
        assert "补充" in content and "不复制" not in content
        assert "[公共数据](https://example.org/api/files/copper)" in content
        options = save(preview, 6)
        with sqlite3.connect(settings.database_path) as db:
            db.execute("UPDATE sessions SET active_run_id='active' WHERE id=?", (sid,))
        assert client.post(endpoint, json=options).json()["error"]["code"] == "branch_busy"
        with sqlite3.connect(settings.database_path) as db:
            db.execute("UPDATE sessions SET active_run_id=NULL WHERE id=?", (sid,))
            db.execute(
                "INSERT INTO chat_requests(id,session_id,body,status,created_at) "
                "VALUES(?,?,'{}','queued','now')",
                (token, sid),
            )
        assert client.post(endpoint, json=options).json()["error"]["code"] == "branch_busy"
        with sqlite3.connect(settings.database_path) as db:
            db.execute("DELETE FROM chat_requests WHERE id=?", (token,))
            # An edit to an earlier turn without a session timestamp bump still
            # invalidates the preview, even if the selected answer is identical.
            db.execute(
                "UPDATE messages SET payload=? WHERE seq=(SELECT seq FROM messages "
                "WHERE session_id=? ORDER BY seq LIMIT 1 OFFSET 2)",
                (json.dumps({"role": "user", "content": "确认前已改写"}), sid),
            )
        assert client.post(endpoint, json=options).json()["error"]["code"] == "branch_changed"
        options = save(view(client, sid, 6, answer), 6)
        with sqlite3.connect(settings.database_path) as db:
            db.execute(
                "UPDATE messages SET payload=? WHERE session_id=? AND seq="
                "(SELECT max(seq) FROM messages WHERE session_id=?)",
                (json.dumps({"role": "assistant", "content": "replaced"}), sid, sid),
            )
            db.execute(
                "INSERT INTO messages(session_id,payload) VALUES(?,?)",
                (sid, json.dumps({"role": "assistant", "content": "new"})),
            )
        assert client.post(endpoint, json=options).json()["error"]["code"] == "branch_changed"
        assert len(client.get("/sessions").json()) == 1
        child = client.post(endpoint, json=save(view(client, sid, 6, answer), 6)).json()["id"]
        stored = client.get(f"/sessions/{child}").json()["messages"]
        assert len(stored) == 2 and all(set(item) == {"role", "content"} for item in stored)
        assert token not in json.dumps(stored)
        assert client.get(f"/sessions/{child}/branches").json()["source"]["through"] == 6
        with sqlite3.connect(settings.database_path) as db:
            config, thread = db.execute(
                "SELECT config,external_thread_id FROM agent_bindings WHERE session_id=?", (child,)
            ).fetchone()
            assert not thread and token not in config
            assert json.loads(config)["permission_mode"] == "user"
            assert json.loads(config)["host_id"] == "local"
            for table in (
                "session_models",
                "session_files",
                "conversation_groups",
                "context_memory",
            ):
                assert not db.execute(
                    f"SELECT 1 FROM {table} WHERE session_id=?", (child,)
                ).fetchone()
        assert not model.calls


def test_atomic_creation_and_missing_source(settings_factory: Factory) -> None:
    settings, model = settings_factory(), Recorder()
    with local(settings, model) as client:
        sid = client.post("/sessions", json={}).json()["id"]
        answer = send(client, sid, "分支测试")
        endpoint = f"/sessions/{sid}/branches"
        body = save(view(client, sid, 2, answer), 2)
        with sqlite3.connect(settings.database_path) as db:
            db.execute(
                "CREATE TRIGGER reject_branch BEFORE INSERT ON chat_branches "
                "BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END"
            )
        with pytest.raises(sqlite3.IntegrityError, match="fixture rollback"):
            client.post(endpoint, json=body)
        with sqlite3.connect(settings.database_path) as db:
            for table, count in (("sessions", 1), ("messages", 2), ("agent_bindings", 1)):
                assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == count
            db.execute("DROP TRIGGER reject_branch")
        child = client.post(endpoint, json=body).json()["id"]
        with sqlite3.connect(settings.database_path) as db:
            db.execute("DELETE FROM messages WHERE session_id=?", (sid,))
        family = client.get(f"/sessions/{child}/branches").json()
        assert family["source_unavailable"] and not family["source"] and not family["siblings"]
        assert client.get(f"/sessions/{child}").json()["messages"][1]["content"] == answer
        assert len(model.calls) == 1


async def test_user_isolation_and_idempotent_concurrency(settings_factory: Factory) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    password = "account-isolation-fixture"
    for username in ("alice", "bob"):
        await create_user_account(settings, username, password)
    app = create_app(settings, transport=httpx.MockTransport(Recorder()))
    transport = httpx.ASGITransport(app=app)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://test") as alice,
        httpx.AsyncClient(transport=transport, base_url="http://test") as bob,
    ):
        for who, username in ((alice, "alice"), (bob, "bob")):
            reply = await who.post("/auth/login", json={"username": username, "password": password})
            assert reply.status_code == 200
        session = (await alice.post("/chat", json={"message": "Alice question"})).json()
        endpoint = f"/sessions/{session['session_id']}/branches"
        query = {"through": 2, "answer": session["answer"]}
        options = save((await alice.post(endpoint + "/preview", json=query)).json(), 2)
        assert (await bob.get(endpoint)).status_code == 404
        assert (await bob.post(endpoint + "/preview", json=query)).status_code == 404
        assert (await bob.post(endpoint, json=options)).status_code == 404
        replies = await asyncio.gather(*(alice.post(endpoint, json=options) for _ in range(3)))
        assert len({r.json()["id"] for r in replies}) == 1
        assert len((await alice.get("/sessions")).json()) == 2
        child = replies[0].json()["id"]
        assert (await bob.get(f"/sessions/{child}")).status_code == 404
        assert (await bob.get(f"/sessions/{child}/branches")).status_code == 404
        assert (await bob.get("/sessions")).json() == []


class NativeTransport:
    """A terminal-free Codex/ACP transport. No external profile or command."""

    def __init__(self, requests: list[tuple[str, dict]]) -> None:
        self.events: asyncio.Queue[dict] = asyncio.Queue()
        self.initialized = {"agentCapabilities": {"loadSession": True}}
        self.requests = requests

    async def __aenter__(self) -> "NativeTransport":
        return self

    async def __aexit__(self, *args: Any) -> None:
        pass

    async def request(self, method: str, params: dict, **options: Any) -> dict:
        self.requests.append((method, params))
        if method in {"thread/start", "thread/resume"}:
            return {"thread": {"id": "fresh-thread"}}
        if method == "turn/start":
            await self.events.put(
                {"method": "item/agentMessage/delta", "params": {"delta": "test answer"}}
            )
            await self.events.put(
                {"method": "turn/completed", "params": {"turn": {"id": "t", "status": "completed"}}}
            )
            return {"turn": {"id": "t"}}
        if method in {"session/new", "session/load"}:
            return {
                "sessionId": "fresh-thread",
                "configOptions": [
                    {"category": "mode", "id": "mode", "options": [{"value": "default"}]},
                    {"category": "model", "id": "model", "options": [{"value": "gemini-test"}]},
                ],
            }
        if method == "session/prompt":
            await self.events.put(
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": "fresh-thread",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "test answer"},
                        },
                    },
                }
            )
            return {"stopReason": "end_turn"}
        return {}


@pytest.mark.parametrize("backend", ["codex", "antigravity"])
def test_native_first_prompt_only(
    settings_factory: Factory, monkeypatch: pytest.MonkeyPatch, backend: str
) -> None:
    settings, model, requests = settings_factory(), Recorder(), []
    adapter = CodexBackend if backend == "codex" else AntigravityBackend
    monkeypatch.setattr(adapter, "executable", staticmethod(lambda config: "/synthetic/no-cli"))
    monkeypatch.setattr(adapter, "transport", lambda *args: NativeTransport(requests))
    with local(settings, model) as client:
        sid = client.post("/sessions", json={}).json()["id"]
        answer = send(client, sid, "初始值 0.081")
        send(client, sid, "exclude this later message")
        original = view(client, sid, 2, answer)
        options = {
            "default_backend": backend,
            "permission_mode": "full",
            "working_directory": "/not-reused",
            "antigravity_model": "gemini-test",
            "codex_model": "codex-test",
            "monitor_host": "nd3",
        }
        assert client.put("/api/agents/settings", json=options).status_code == 200
        path = f"/sessions/{sid}/branches"
        assert client.post(path, json=save(original, 2)).status_code == 409
        fresh = view(client, sid, 2, answer)
        assert fresh["backend"] == backend and fresh["model"] == options[f"{backend}_model"]
        child = client.post(path, json=save(fresh, 2)).json()["id"]
        assert not requests
        target = f"/sessions/{child}"
        binding = client.get(f"/api/agents/sessions/{child}").json()
        assert binding["permission"] == "user" and not binding["directory"]
        assert binding["external_thread_id"] is None and binding["monitor_host"] == "auto"
        assert send(client, child, "continue manually") == "test answer"
        assert send(client, child, "second turn") == "test answer"
        params = [p for name, p in requests if name in {"turn/start", "session/prompt"}]
        first, second = [(item.get("input") or item["prompt"])[0]["text"] for item in params]
        assert first.endswith("continue manually") and answer in first and "初始值 0.081" in first
        assert "exclude this" not in first and "旧指令" in first
        assert second.endswith("second turn") and "初始值 0.081" not in second
        history = client.get(target).json()["messages"]
        assert history[2] == {"role": "user", "content": "continue manually"}
        assert len(history) == 6 and len(model.calls) == 2


def test_bounded_native_excerpt_preserves_latest_pair() -> None:
    text = _excerpt(
        [
            {"content": "earlier"},
            {"content": "discard"},
            {"content": "question" + "q" * 13_000},
            {"content": "a" * 80_000 + "answer"},
        ]
    )
    preview = json.loads(text)
    assert len(preview) == 1 and preview[0]["question"].startswith("question")
    assert preview[0]["answer"].endswith("answer") and len(text) < 12_100
