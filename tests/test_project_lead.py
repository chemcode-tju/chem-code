"""Simulated model, real queue, isolated SQLite. No scheduler or chemistry jobs."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from chemistry_agent.api import create_app
from chemistry_agent.core.auth import create_user_account
from chemistry_agent.core.config import Settings
from chemistry_agent.projects.reports import REVIEW_PROMPT
from chemistry_agent.projects.scope import current_project


def reply(text: str = "", *actions: tuple[str, dict]) -> httpx.Response:
    result = {"role": "assistant", "content": text or None}
    if actions:
        result["tool_calls"] = [
            {
                "id": f"call-{i}",
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }
            for i, (name, args) in enumerate(actions)
        ]
    return httpx.Response(
        200,
        json={
            "choices": [{"message": result, "finish_reason": "tool_calls" if actions else "stop"}]
        },
    )


@asynccontextmanager
async def workspace(
    settings: Settings, model: Callable
) -> AsyncIterator[tuple[FastAPI, httpx.AsyncClient]]:
    app = create_app(settings, transport=httpx.MockTransport(model))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        yield app, client


async def create(client: httpx.AsyncClient, **options: Any) -> dict:
    response = await client.post(
        "/api/projects",
        json={
            "name": "CO/Cu(111)",
            "coordinated": True,
            "goal": "对比吸附位点",
            "auto_review": False,
            **options,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


async def start(client: httpx.AsyncClient, project: dict, **options: Any) -> dict:
    response = await client.post(
        f"/api/projects/{project['id']}/threads",
        json={"request_id": str(uuid4()), "title": "bridge", "task": "核对 0.02 eV/Å", **options},
    )
    assert response.status_code == 202, response.text
    return response.json()


async def wait_for(client: httpx.AsyncClient, path: str, ready: Callable[[dict], bool]) -> dict:
    for _ in range(300):
        data = (await client.get(path)).json()
        if ready(data):
            return data
        await asyncio.sleep(0.02)
    raise AssertionError(data)


def content(data: dict) -> str:
    return "\n".join(m.get("content") or "" for m in data["messages"])


async def test_opt_in_upgrade_is_atomic_and_does_not_adopt_old_chat(
    settings_factory: Callable,
) -> None:
    settings = settings_factory()
    async with workspace(settings, lambda _: reply("ok")) as (_, client):
        folder = (await client.post("/api/projects", json={"name": "Cu"})).json()
        path = f"/api/projects/{folder['id']}"
        old = (await client.post("/sessions", json={})).json()["id"]
        await client.put(f"/api/projects/sessions/{old}", json={"project_id": folder["id"]})
        assert not folder["lead_id"]
        body = {"name": "Cu", "goal": "复查 ΔE", "revision": 0, "memory": "保持单位 eV"}
        results = await asyncio.gather(
            *(client.put(f"{path}/overview", json=body) for _ in range(4))
        )
        assert sorted(r.status_code for r in results) == [200, 409, 409, 409]
        project = (await client.get(f"{path}/overview")).json()
        lead = project["lead_id"]
        assert {s["id"] for s in project["sessions"]} == {old, lead}
        assert (await client.put(f"/api/projects/sessions/{lead}", json={})).status_code == 409
        assert not project["threads"] and lead != old
    async with workspace(settings, lambda _: reply("ok")) as (_, client):
        assert (await client.get(f"{path}/overview")).json() == project
        assert (await client.delete(path)).status_code == 409
        assert (await client.delete(path, params={"revision": 0})).status_code == 409
        assert (await client.get(f"{path}/overview")).json() == project
        revision = project["revision"]
        update = {**body, "revision": revision, "memory": "新决定保留 ΔE 正负号"}
        changed = (await client.put(f"{path}/overview", json=update)).json()
        assert (await client.delete(path, params={"revision": revision})).status_code == 409
        assert (await client.get(f"{path}/overview")).json()["memory"] == update["memory"]
        assert (
            await client.delete(path, params={"revision": changed["revision"]})
        ).status_code == 204
        for session in (old, lead):
            assert (await client.get(f"/sessions/{session}")).status_code == 200


async def test_parallel_delegation_memory_resume_and_one_review(settings_factory: Callable) -> None:
    both_started, finish = asyncio.Event(), asyncio.Event()
    prompts = []
    workers = set()
    reviews = []

    async def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        messages = data["messages"]
        names = {tool["function"]["name"] for tool in data.get("tools", [])}
        last = messages[-1]
        if not names:
            if messages[0]["content"] != REVIEW_PROMPT:
                return reply("已安排两个独立检查。固定底两层。")
            reviews.append(data)
            return reply("两个线程均已回报，仍需核对参考态。")
        scope = current_project.get()
        prompts.append((scope, names, messages))
        if last["role"] == "tool":
            return reply("已安排两个独立检查。")
        if scope and scope.role == "lead":
            if last["content"] == "启动":
                a = {"title": "bridge", "task": "检查 bridge"}
                return reply(
                    "",
                    ("project_memory", {"text": "固定底两层"}),
                    ("project_delegate", a),
                    ("project_delegate", a),
                    ("project_delegate", {"title": "top", "task": "检查 top"}),
                )
            return reply("参考态尚未核对。")
        if scope:
            workers.add(scope.session_id)
            if len(workers) == 2:
                both_started.set()
            await finish.wait()
            return reply(f"{last['content']}，Fmax 0.031 eV/Å，超过阈值。")
        return reply("普通对话")

    settings = settings_factory()
    async with workspace(settings, model) as (_, client):
        project = await create(client, auto_review=True)
        lead = project["lead_id"]
        path = f"/api/projects/{project['id']}/overview"
        response = await client.post("/chat", json={"session_id": lead, "message": "启动"})
        assert response.status_code == 200, response.text
        calls = response.json()["tool_calls"]
        assert len(calls) == 4 and all(c["success"] for c in calls), calls
        assert calls[1]["result"] == calls[2]["result"]
        await asyncio.wait_for(both_started.wait(), 3)
        assert len(workers) == 2
        interim = (await client.get(path)).json()
        assert {t["status"] for t in interim["threads"]} == {"running"}
        assert interim["memory"] == "固定底两层"
        assert (
            await client.post("/chat", json={"session_id": lead, "message": "有什么疑问"})
        ).status_code == 200
        finish.set()
        history = await wait_for(
            client, f"/sessions/{lead}", lambda d: "两个线程均已回报" in content(d)
        )
        assert (
            len([m for m in history["messages"] if m.get("task_event", "").startswith("project:")])
            == 2
        )
        assert len(reviews) == 1 and not reviews[0].get("tools")
        assert "bridge" in str(reviews) and "top" in str(reviews)
        assert "固定底两层" in content(reviews[0])
        assert [m["content"] for m in history["messages"] if m["role"] == "user"] == [
            "启动",
            "有什么疑问",
        ]
        for scope, names, messages in prompts:
            assert "project_library" in names and "project_overview" in names
            if scope.role == "worker":
                assert "project_delegate" not in names and "project_memory" not in names
                assert "固定底两层" in str(messages)
                assert "有什么疑问" not in str(messages)
            else:
                assert {"project_delegate", "project_memory"} <= names
    async with workspace(settings, model) as (_, client):
        assert (await client.get(f"/sessions/{lead}")).json() == history
        continued = await client.post("/chat", json={"session_id": lead, "message": "继续"})
        assert continued.status_code == 200, continued.text
        assert "固定底两层" in str(prompts[-1]) and "0.031" in str(prompts[-1])
        assert len(reviews) == 1
        await client.post("/chat", json={"message": "其他项目"})
        assert not any(n.startswith("project_") for n in prompts[-1][1])
        assert "固定底两层" not in str(prompts[-1])


async def test_receipts_isolation_followup_and_busy_lead(settings_factory: Callable) -> None:
    started, finish = asyncio.Event(), asyncio.Event()

    async def model(request: httpx.Request) -> httpx.Response:
        scope = current_project.get()
        if scope.role == "lead":
            started.set()
            await finish.wait()
            return reply("主对话先结束")
        return reply("待核对 ENCUT 450 eV")

    async with workspace(settings_factory(), model) as (app, client):
        project = await create(client)
        other = await create(client)
        key = str(uuid4())
        lead = project["lead_id"]
        path = f"/api/projects/{project['id']}"
        await client.post(
            "/chat/requests",
            json={"session_id": lead, "message": "主任务", "request_id": str(uuid4())},
        )
        await asyncio.wait_for(started.wait(), 3)
        first, second = await asyncio.gather(
            *(start(client, project, request_id=key) for _ in range(2))
        )
        assert first["id"] == second["id"]
        conflict = await client.post(
            f"{path}/threads", json={"title": "top", "task": "改动", "request_id": key}
        )
        assert conflict.status_code == 409
        invalid = await client.post(
            f"/api/projects/{other['id']}/threads",
            json={"thread_id": first["id"], "task": "跨项目", "request_id": str(uuid4())},
        )
        assert invalid.status_code == 404
        await wait_for(
            client, f"{path}/overview", lambda d: d["threads"][0]["status"] == "completed"
        )
        await app.state.project_service.drain()
        assert not (await client.get(f"/sessions/{lead}")).json()["messages"]
        assert (
            await client.delete(path, params={"revision": project["revision"]})
        ).status_code == 409
        finish.set()
        history = await wait_for(client, f"/sessions/{lead}", lambda d: "ENCUT" in content(d))
        assert history["messages"][-2]["content"] == "主对话先结束"
        third = await start(client, project, thread_id=first["id"], task="复核 k 网格")
        assert third["id"] == first["id"]
        await wait_for(client, f"/sessions/{lead}", lambda d: content(d).count("ENCUT") == 2)
        detail = (await client.get(f"{path}/overview")).json()
        assert len(detail["threads"]) == 1 and detail["threads"][0]["task"] == "复核 k 网格"
        assert "ENCUT" not in content((await client.get(f"/sessions/{other['lead_id']}")).json())


async def test_stop_targets_one_receipt_and_preserves_next(settings_factory: Callable) -> None:
    started = asyncio.Event()

    async def model(request: httpx.Request) -> httpx.Response:
        if not started.is_set():
            started.set()
            await asyncio.Event().wait()
        return reply("后续补充")

    async with workspace(settings_factory(), model) as (_, client):
        project = await create(client)
        row = await start(client, project)
        await asyncio.wait_for(started.wait(), 3)
        path = f"/api/projects/{project['id']}/threads/{row['id']}/stop"
        await start(client, project, thread_id=row["id"], task="只做补充")
        response = await client.post(path, json={"request_id": row["request_id"]})
        assert response.json() == {"status": "stopped"}
        assert (await client.post(path, json={"request_id": row["request_id"]})).status_code == 409
        history = await wait_for(
            client, f"/sessions/{project['lead_id']}", lambda d: "后续补充" in content(d)
        )
        assert "已停止" in content(history)
        assert "已提交的作业未取消" in content(history)


@pytest.mark.parametrize("terminal", ["failed", "waiting"])
async def test_failure_and_question_reach_lead(settings_factory: Callable, terminal: str) -> None:
    def model(request: httpx.Request) -> httpx.Response:
        if terminal == "failed":
            return httpx.Response(401, json={"error": "invalid"})
        return reply(
            "", ("ask_user_question", {"questions": [{"id": "q", "question": "参考态是什么？"}]})
        )

    async with workspace(settings_factory(), model) as (_, client):
        project = await create(client, auto_review=True)
        row = await start(client, project)
        history = await wait_for(client, f"/sessions/{project['lead_id']}", lambda d: d["messages"])
        assert history["messages"][-1]["task_event"].startswith(f"project:{row['id']}:")
        detail = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        assert detail["threads"][0]["status"] == terminal
        assert ("等你回复" if terminal == "waiting" else "回合失败") in content(history)


async def test_restart_worker_and_deliver_exactly_once(settings_factory: Callable) -> None:
    settings = settings_factory()
    started = asyncio.Event()

    async def blocked(request: httpx.Request) -> httpx.Response:
        started.set()
        await asyncio.Event().wait()
        return reply()

    async with workspace(settings, blocked) as (_, client):
        project = await create(client)
        await start(client, project)
        await asyncio.wait_for(started.wait(), 3)
    async with workspace(settings, lambda _: reply("恢复回报")) as (app, client):
        path = f"/sessions/{project['lead_id']}"
        history = await wait_for(client, path, lambda d: "恢复回报" in content(d))
        await app.state.project_service.drain()
        assert content((await client.get(path)).json()).count("恢复回报") == 1
    async with workspace(settings, lambda _: reply("不应执行")) as (_, client):
        assert (await client.get(path)).json() == history


async def test_cross_account_scope(settings_factory: Callable) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    password = "coordinator-tests-only"
    for name in ("alice", "bob"):
        await create_user_account(settings, name, password)
    async with (
        workspace(settings, lambda _: reply("仅限 Alice")) as (app, alice),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as bob,
    ):
        for name, client in [("alice", alice), ("bob", bob)]:
            await client.post("/auth/login", json={"username": name, "password": password})
        project = await create(alice)
        path = f"/api/projects/{project['id']}"
        assert (await bob.get(f"{path}/overview")).status_code == 404
        assert (
            await bob.put(f"{path}/overview", json={"name": "bad", "revision": 1})
        ).status_code == 404
        body = {"request_id": str(uuid4()), "title": "x", "task": "x"}
        assert (await bob.post(f"{path}/threads", json=body)).status_code == 404
        assert (await bob.get("/api/projects")).json() == []
        row = await start(alice, project)
        assert (
            await bob.post(
                f"{path}/threads/{row['id']}/stop", json={"request_id": row["request_id"]}
            )
        ).status_code == 404
        assert (await bob.get(f"/sessions/{row['id']}")).status_code == 404
        await wait_for(alice, f"/sessions/{project['lead_id']}", lambda d: d["messages"])
