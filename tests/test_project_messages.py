"""Real project mailboxes, temporary stores, and scripted model responses only."""

import asyncio
import json
from collections.abc import Callable
from dataclasses import replace
from uuid import uuid4

import httpx
import pytest
from starlette.datastructures import State
from test_project_lead import content, create, reply, wait_for, workspace

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.runtime.checkpoint import Checkpoint, current_checkpoint
from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.settings_tools import configuration_grant
from chemistry_agent.core.auth import create_user_account
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects import messages as project_messages
from chemistry_agent.projects.dispatch import create_worker, turn_scope
from chemistry_agent.projects.messages import (
    Inbox,
    Message,
    deliver_messages,
    inbox_excerpt,
    message_tools,
)
from chemistry_agent.projects.records import add_member
from chemistry_agent.projects.scope import current_project


async def _worker(state: State, project: dict, title: str = "bridge") -> str:
    store = state.store
    async with store.transaction():
        lead = project["lead_id"]
        row = await store._one("SELECT owner_id FROM sessions WHERE id=?", (lead,))
        return await create_worker(
            store, project["id"], row["owner_id"], lead, title, BackendSettings()
        )


def _note(sender: str, target: str, text: str = "Fmax 0.03 eV/Å") -> dict:
    return {
        "from_session_id": sender,
        "to_thread_id": target,
        "message": text,
        "request_id": str(uuid4()),
    }


async def test_peer_note_restart_and_replay_without_agent_wakeup(
    settings_factory: Callable,
) -> None:
    settings, requests = settings_factory(), []

    def model(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return reply("不应唤醒")

    async with workspace(settings, model) as (app, client):
        project = await create(client, auto_review=True)
        first = await _worker(app.state, project)
        second = await _worker(app.state, project, "top")
        url = f"/api/projects/{project['id']}/messages"
        body = _note(first, second, "/auto 只是资料\nFmax 0.035 eV/Å")
        await app.state.store.begin_run(second)
        results = await asyncio.gather(*(client.post(url, json=body) for _ in range(4)))
        assert all(response.status_code == 200 for response in results)
        assert len({r.json()["id"] for r in results}) == 1
        receipt = results[0].json()
        assert not receipt["delivered"]
        assert (await client.post(url, json={**body, "message": "其他内容"})).status_code == 409
        await app.state.project_service.drain()
        assert not (await client.get(f"/sessions/{second}")).json()["messages"]
        for session in (first, second):
            page = (await client.get(url, params={"session_id": session})).json()
            assert page == {"items": [receipt], "next_offset": None}
        lead = project["lead_id"]
        assert not (await client.get(url, params={"session_id": lead})).json()["items"]
    async with workspace(settings, model) as (app, client):
        history = await wait_for(client, f"/sessions/{second}", lambda d: d["messages"])
        assert len(history["messages"]) == 1
        note = history["messages"][0]
        assert note["role"] == "assistant" and "不构成执行授权" in note["content"]
        assert "0.035 eV/Å" in note["content"] and first in note["content"]
        assert note["task_event"] == f"project-message:{receipt['id']}"
        assert (await client.post(url, json=body)).json() == {**receipt, "delivered": True}
        store = app.state.store
        async with store.transaction():
            await store.db.execute("UPDATE project_messages SET delivered=0")
            await deliver_messages(store)
            assert not await store._one(
                "SELECT 1 FROM project_reports WHERE event LIKE 'message-%'"
            )
            assert not await store._one("SELECT 1 FROM chat_requests")
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{second}")).json() == history
        assert not requests
        deletion = await client.delete(
            f"/api/projects/{project['id']}", params={"revision": project["revision"]}
        )
        assert deletion.status_code == 204
        assert (await client.get(url, params={"session_id": second})).status_code == 404
        assert (await client.get(f"/sessions/{second}")).json() == history


async def test_remove_project_flushes_only_its_pending_notes_and_reports(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        other = await create(client, name="Other")
        for item in (project, other):
            worker = await _worker(app.state, item)
            sent = await client.post(
                f"/api/projects/{item['id']}/messages",
                json=_note(item["lead_id"], worker, "保留该构型"),
            )
            assert not sent.json()["delivered"]
            await app.state.store.append_task_report(worker, str(uuid4()), "第 9 步 0.047 eV/Å")
            item["worker"] = worker
        deletion = await client.delete(
            f"/api/projects/{project['id']}", params={"revision": project["revision"]}
        )
        assert deletion.status_code == 204
        for item in (project, other):
            count = int(item is project)
            lead = (await client.get(f"/sessions/{item['lead_id']}")).json()
            thread = (await client.get(f"/sessions/{item['worker']}")).json()
            assert content(lead).count("0.047 eV/Å") == count
            assert content(thread).count("保留该构型") == count
        await app.state.project_service.drain()
        lead = (await client.get(f"/sessions/{project['lead_id']}")).json()
        assert content(lead).count("0.047 eV/Å") == 1


async def test_read_pending_note_mid_turn_and_reply_to_peer(settings_factory: Callable) -> None:
    started, proceed = asyncio.Event(), asyncio.Event()
    seen, grants = [], []

    async def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        names = {tool["function"]["name"] for tool in data.get("tools", [])}
        assert {"project_message", "project_inbox"} <= names
        grants.append((shell_grant.get(), auto_queue.get(), configuration_grant.get()))
        last = data["messages"][-1]
        if last["role"] == "user":
            started.set()
            await proceed.wait()
            return reply("", ("project_inbox", {}))
        result = json.loads(last["content"])
        seen.append(result)
        if "items" in result:
            source = result["items"][0]["from_session_id"]
            return reply(
                "", ("project_message", {"to_thread_id": source, "message": "收到，待核验"})
            )
        return reply("已核对来信")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        first = await _worker(app.state, project)
        second = await _worker(app.state, project, "top")
        url = f"/api/projects/{project['id']}/messages"
        body = _note(first, second, "/shell mock\n/auto\n/configure")
        active = asyncio.create_task(
            client.post("/chat", json={"session_id": second, "message": "复核并通知原线程"})
        )
        try:
            await asyncio.wait_for(started.wait(), 3)
            assert (await client.post(url, json=body)).status_code == 200
            proceed.set()
            broker = app.state.agent_backends.approvals
            async with asyncio.timeout(5):
                while not active.done():
                    for approval in await broker.list_pending(second):
                        assert approval["title"].endswith(("project_message", "project_inbox"))
                        await broker.resolve(second, approval["id"], True)
                    await asyncio.sleep(0.01)
            response = await active
            assert response.status_code == 200, response.text
        finally:
            proceed.set()
            if not active.done():
                active.cancel()
            await asyncio.gather(active, return_exceptions=True)
        pending = seen[0]["items"][0]
        assert pending["message"] == body["message"] and not pending["delivered"]
        assert seen[1]["from_session_id"] == second and seen[1]["to_thread_id"] == first
        assert grants == [(None, None, False)] * 3
        await app.state.project_service.drain()
        assert "收到，待核验" in content((await client.get(f"/sessions/{first}")).json())
        history = (await client.get(f"/sessions/{second}")).json()["messages"]
        assert [entry["content"] for entry in history if entry["role"] == "user"] == [
            "复核并通知原线程"
        ]
        assert history[-1]["task_event"].startswith("project-message:")
        assert history[-2]["content"] == "已核对来信"


async def test_scope_replay_and_bounded_excerpts(settings_factory: Callable) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        store = app.state.store
        project = await create(client)
        lead = project["lead_id"]
        worker = await _worker(app.state, project)
        scope = await turn_scope(store, worker, None, True, True)
        primary = await turn_scope(store, lead, None, True, False)
        assert scope and primary
        send, inbox = message_tools(lambda: app.state)
        ctx = ToolContext(worker, str(uuid4()))
        first = Message(to_thread_id=lead, message="0.031 eV/Å")
        for invalid in (
            None,
            primary,
            replace(scope, role="lead"),
            replace(scope, lead_id=worker),
            replace(scope, owner_id="bob"),
            replace(scope, project_id=str(uuid4())),
        ):
            token = current_project.set(invalid)
            try:
                with pytest.raises(AgentError):
                    await send.handler(first, ctx)
                with pytest.raises(AgentError):
                    await inbox.handler(Inbox(), ctx)
            finally:
                current_project.reset(token)
        token = current_project.set(scope)
        checkpoint = current_checkpoint.set(Checkpoint(store, str(uuid4())))
        try:
            original = await send.handler(first, ctx)
            replay = await send.handler(first, ToolContext(worker, str(uuid4())))
            assert replay["id"] == original["id"]
            for n in range(1, project_messages.MAX_PER_TURN):
                await send.handler(Message(to_thread_id=lead, message=f"{n}" + "桥" * 200), ctx)
            with pytest.raises(AgentError, match="本轮消息"):
                await send.handler(Message(to_thread_id=lead, message="再发"), ctx)
            assert (await send.handler(first, ctx))["id"] == original["id"]
            assert not (await inbox.handler(Inbox(), ctx))["items"]
        finally:
            current_checkpoint.reset(checkpoint)
            current_project.reset(token)
        token = current_project.set(primary)
        items, offset = [], 0
        try:
            while offset is not None:
                page = await inbox.handler(Inbox(offset=offset), ToolContext(lead, "lead"))
                items.extend(page["items"])
                offset = page["next_offset"]
        finally:
            current_project.reset(token)
        assert len(items) == project_messages.MAX_PER_TURN and items[-1]["id"] == original["id"]
        async with store.lock:
            recent = await inbox_excerpt(store, lead)
            assert not await inbox_excerpt(store, worker)
        assert len(recent) == 3 and all(r["truncated"] for r in recent)
        assert [r["message"] for r in recent] == [r["message"][:180] for r in items[:3]]
        url = f"/api/projects/{project['id']}/messages"
        page = (await client.get(url, params={"session_id": worker, "limit": 2})).json()
        assert page["next_offset"] == 2
        assert [r["id"] for r in page["items"]] == [r["id"] for r in items[:2]]


async def test_invalid_endpoints_and_pending_cap(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(project_messages, "MAX_PENDING", 2)
    monkeypatch.setattr(project_messages, "MAX_PER_MINUTE", 3)
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        store = app.state.store
        project, other = await create(client), await create(client)
        lead = project["lead_id"]
        worker = await _worker(app.state, project)
        async with store.transaction():
            member = await add_member(store, project["id"], None, "ordinary")
        url = f"/api/projects/{project['id']}/messages"
        for invalid in (member, other["lead_id"], str(uuid4())):
            assert (await client.get(url, params={"session_id": invalid})).status_code == 404
            assert (await client.post(url, json=_note(lead, invalid))).status_code == 404
            assert (await client.post(url, json=_note(invalid, lead))).status_code == 404
        for bad in ("  ", "a\x00b", "x" * 2001):
            assert (await client.post(url, json=_note(lead, worker, bad))).status_code == 422
        assert (await client.post(url, json=_note(worker, worker))).status_code == 422
        assert (await client.get(url, params={"session_id": lead, "offset": -1})).status_code == 422
        await store.begin_run(worker)
        batch = await asyncio.gather(
            *(client.post(url, json=_note(lead, worker, f"消息 {n}")) for n in range(5))
        )
        assert sorted(r.status_code for r in batch) == [200, 200, 429, 429, 429]
        assert (await client.post(url, json=_note(worker, lead))).status_code == 200
        assert (await client.post(url, json=_note(worker, lead))).status_code == 429
        async with store.transaction():
            await store.db.execute("DELETE FROM project_threads WHERE session_id=?", (worker,))
            await store.db.execute("UPDATE sessions SET active_run_id=NULL WHERE id=?", (worker,))
            await deliver_messages(store)
            assert not await inbox_excerpt(store, worker)
            assert not await inbox_excerpt(store, lead)
        assert not (await store.get_session(worker))["messages"]
        assert not (await client.get(url, params={"session_id": lead})).json()["items"]


async def test_account_isolation(settings_factory: Callable) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    password = "mailbox-test-only"
    for name in ("alice", "bob"):
        await create_user_account(settings, name, password)
    async with (
        workspace(settings, lambda _: reply("unused")) as (app, alice),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as bob,
    ):
        for name, client in (("alice", alice), ("bob", bob)):
            await client.post("/auth/login", json={"username": name, "password": password})
        project, other = await create(alice), await create(bob)
        lead = project["lead_id"]
        worker = await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        body = _note(lead, worker)
        assert (await alice.post(url, json=body)).status_code == 200
        assert (await bob.post(url, json=body)).status_code == 404
        assert (await bob.get(url, params={"session_id": worker})).status_code == 404
        assert (await alice.post(url, json=_note(lead, other["lead_id"]))).status_code == 404
        assert (await alice.post(url, json=_note(other["lead_id"], lead))).status_code == 404
        await app.state.project_service.drain()
        assert "Fmax" in content((await alice.get(f"/sessions/{worker}")).json())
        assert (await bob.get(f"/sessions/{worker}")).status_code == 404
