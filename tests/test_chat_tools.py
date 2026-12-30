"""Search and personal library regressions. Only temporary fixtures are used."""

from __future__ import annotations

import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from chemistry_agent.api import create_app
from chemistry_agent.core.auth import create_user_account
from chemistry_agent.core.config import Settings
from chemistry_agent.storage.store import Store

Factory = Callable[..., Settings]
base = "/api/chat-tools"


async def seed(store: Store, session: str) -> None:
    """Include skipped rows and an attachment to test the public message boundary."""
    history = [
        {
            "role": "user",
            "content": "CO₂ · 电解质\n\n<user_provided_reference>\n"
            "privatecontext\n</user_provided_reference>",
        },
        {"role": "assistant", "content": "privateactivity", "tool_calls": [{"id": "test"}]},
        {"role": "tool", "content": "privateresult"},
        {
            "role": "assistant",
            "content": "吸附能 · −0.81 eV · CO₂",
            "reasoning_content": "privatethought",
        },
        {"role": "user", "content": "复核 12.5%_test"},
        {"role": "assistant", "content": "复核完成。保留 −0.81 EV · 12.5%_test"},
    ]
    async with store.transaction():
        await store.db.executemany(
            "INSERT INTO messages(session_id,payload) VALUES(?,?)",
            [(session, json.dumps(row, ensure_ascii=False)) for row in history],
        )


def test_search_through_tools_scope_and_cursor(settings_factory: Factory) -> None:
    with TestClient(create_app(settings_factory())) as client:
        session = client.post("/sessions", json={"title": "CO₂ 脱附"}).json()["id"]
        client.portal.call(seed, client.app.state.store, session)
        project = client.post("/api/projects", json={"name": "训练测试"}).json()["id"]

        async def link() -> None:
            store = client.app.state.store
            async with store.transaction():
                await store.db.execute(
                    "INSERT INTO project_sessions VALUES(?,?)", (session, project)
                )

        client.portal.call(link)

        def find(query: str, **options: object) -> dict:
            response = client.post(f"{base}/find", json={"query": query, **options})
            assert response.status_code == 200, response.text
            return response.json()

        assert find("private")["messages"] == []
        assert [r["session"] for r in find("co₂")["titles"]] == [session]
        assert [r["through"] for r in find("co₂")["messages"]] == [4, 1]
        assert find("co₂", scope="titles")["messages"] == []
        assert find("12.5%_test", scope="user")["messages"][0]["through"] == 5
        assert not find("CO₂", project=str(uuid4()))["messages"]
        assert not find("CO₂", session=str(uuid4()))["messages"]
        first = find("EV −0.81", scope="assistant", project=project, limit=1)
        assert first["messages"][0]["through"] == 6
        assert first["messages"][0]["project"] == "训练测试"
        second = find("EV −0.81", scope="assistant", before=first["before"], limit=1)
        assert second["messages"][0]["through"] == 4 and second["before"] is None
        assert all("private" not in result["snippet"] for result in find("电解质")["messages"])
        assert not find("%' or 1=1 --")["messages"]
        assert client.post(f"{base}/find", json={"limit": 0}).status_code == 422


def test_marks_templates_idempotence_conflicts_and_restart(settings_factory: Factory) -> None:
    settings = settings_factory()
    template = f"{base}/templates/{uuid4()}"
    prompt = {"title": "实验", "body": "先分析 {{样本}}。", "pinned": True, "tag": "标签"}
    with TestClient(create_app(settings)) as client:
        session = client.post("/sessions", json={}).json()["id"]
        client.portal.call(seed, client.app.state.store, session)
        mark = {"session": session, "through": 4, "note": "先核对覆盖度", "tag": "吸附能"}
        for bad in (1, 2, 3, 900):
            assert client.put(f"{base}/marks", json=mark | {"through": bad}).status_code == 404
        recorded = client.put(f"{base}/marks", json=mark).json()
        assert client.put(f"{base}/marks", json=mark).json() == recorded
        edited = mark | {"note": "核对参考态", "revision": 1}
        assert client.put(f"{base}/marks", json=edited).json()["revision"] == 2
        assert client.put(f"{base}/marks", json=mark).status_code == 409
        assert client.put(template, json=prompt).json()["revision"] == 1
        assert client.put(template, json=prompt).json()["revision"] == 1
        assert client.put(template, json=prompt | {"body": " ", "revision": 1}).status_code == 422
        assert client.put(template, json=prompt | {"body": "change"}).status_code == 409
        assert (
            client.put(template, json=prompt | {"body": "new", "revision": 1}).json()["revision"]
            == 2
        )
    with TestClient(create_app(settings)) as client:
        note = f"{base}/marks/{recorded['id']}"
        metadata = client.get(f"{base}/marks", params={"session": session}).json()
        assert len(metadata) == 1 and metadata[0]["through"] == 4
        assert not {"snippet", "text", "payload"}.intersection(metadata[0])
        assert client.get(f"{base}/marks").json()[0]["note"] == "核对参考态"
        assert client.get(note).json()["text"] == "吸附能 · −0.81 eV · CO₂"
        assert client.get(f"{base}/templates").json()[0]["body"] == "new"
        for url in (note, template):
            assert client.delete(url, params={"revision": 1}).status_code == 409
            assert client.delete(url, params={"revision": 2}).is_success
        assert not client.get(f"{base}/marks").json()
        assert not client.get(f"{base}/templates").json()
        assert len(client.get(f"/sessions/{session}").json()["messages"]) == 6


@pytest.mark.asyncio
async def test_private_library_isolation(settings_factory: Factory) -> None:
    settings = settings_factory(auth_enabled=True)
    password = "isolated-library-test-only"
    for name in ("alice", "bob"):
        await create_user_account(settings, name, password)
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://localhost"
        ) as alice,
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://localhost"
        ) as bob,
    ):
        assert (await alice.get(f"{base}/marks")).status_code == 401
        for client, name in [(alice, "alice"), (bob, "bob")]:
            await client.post("/auth/login", json={"username": name, "password": password})
        session = (await alice.post("/sessions", json={"title": "Alice"})).json()["id"]
        await seed(app.state.store, session)
        mark = {"session": session, "through": 4, "note": "meeting"}
        note = (await alice.put(f"{base}/marks", json=mark)).json()
        prompt = {"title": "样例模板", "body": "请比较 {{样本}}"}
        template = f"{base}/templates/{uuid4()}"
        assert (await alice.put(template, json=prompt)).is_success
        assert len((await alice.get(f"{base}/marks")).json()) == 1
        assert not (await bob.get(f"{base}/marks")).json()
        assert not (await bob.get(f"{base}/templates")).json()
        result = (await bob.post(f"{base}/find", json={"query": "CO₂", "session": session})).json()
        assert not result["titles"] and not result["messages"]
        assert (await bob.get(f"{base}/marks/{note['id']}")).status_code == 404
        assert (await bob.put(f"{base}/marks", json=mark)).status_code == 404
        assert (await bob.put(template, json=prompt)).status_code == 404
        for url in (f"{base}/marks/{note['id']}", template):
            assert (await bob.delete(url, params={"revision": 1})).status_code == 404
        assert len((await alice.get(f"{base}/marks")).json()) == 1
