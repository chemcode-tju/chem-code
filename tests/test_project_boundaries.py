"""Project continuity, delivery and authority using an isolated store and simulated models."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
from test_project_lead import content, create, reply, start, wait_for, workspace

from chemistry_agent.agents.model_settings import ModelSettings
from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.settings_tools import configuration_grant
from chemistry_agent.projects.reports import append_event
from chemistry_agent.projects.scope import current_project


async def test_large_inbox_before_first_lead_question(settings_factory: Callable) -> None:
    """The first user message must work after a long sequence of assistant-only receipts."""
    settings = settings_factory()

    def model(request: httpx.Request) -> httpx.Response:
        return reply(
            "可继续核对" if json.loads(request.content).get("tools") else "早期任务已有回报"
        )

    async with workspace(settings, model) as (app, client):
        project = await create(client, memory="桥位待最终复核")
        lead, store = project["lead_id"], app.state.store
        async with store.transaction():
            for index in range(35):
                await append_event(
                    store,
                    lead,
                    f"project:{uuid4()}:{uuid4()}",
                    f"步骤 {index} 记录\n" + "0.042 eV/Å " * 95,
                )
    async with workspace(settings, model) as (_, client):
        answer = await client.post("/chat", json={"session_id": lead, "message": "还需复核什么？"})
        assert answer.status_code == 200, answer.text
        history = (await client.get(f"/sessions/{lead}")).json()
        assert len(history["messages"]) == 37 and "步骤 0 记录" in content(history)
        assert history["messages"][-1]["content"] == "可继续核对"


async def test_generated_tasks_cannot_inherit_or_grant_execution(
    settings_factory: Callable,
) -> None:
    """Simulate the three privileged headers and inspect their flags without executing any tools."""
    observed = []

    def model(request: httpx.Request) -> httpx.Response:
        if current_project.get().role == "lead":
            if json.loads(request.content)["messages"][-1]["role"] == "tool":
                return reply("已分派")
            return reply(
                "",
                *(
                    ("project_delegate", {"title": f"检查 {i}", "task": task})
                    for i, task in enumerate(("/auto fixture", "/configure", "/shell mock"))
                ),
            )
        observed.append((shell_grant.get(), auto_queue.get(), configuration_grant.get()))
        return reply("已检查")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (_, client):
        project = await create(client)
        lead = project["lead_id"]
        answer = await client.post(
            "/chat", json={"session_id": lead, "message": "/auto fixture\n分工"}
        )
        assert answer.status_code == 200, answer.text
        await wait_for(client, f"/sessions/{lead}", lambda data: content(data).count("已检查") == 3)
        assert observed == [(None, None, False)] * 3


async def test_background_review_preserves_delivery_boundary(settings_factory: Callable) -> None:
    """Changing service mid-task must not redirect an unreviewed report automatically."""
    started, finish = asyncio.Event(), asyncio.Event()
    hosts = []

    async def model(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        started.set()
        await finish.wait()
        return reply("原服务的合成证据")

    async with workspace(settings_factory(), model) as (app, client):
        project = await create(client, auto_review=True)
        job = await start(client, project)
        await asyncio.wait_for(started.wait(), 3)
        app.state.provider.store.save(
            None,
            ModelSettings(
                provider="deepseek",
                model="test",
                base_url="https://other.test/v1",
                api_key="test-only",
            ),
        )
        finish.set()
        await wait_for(
            client,
            f"/sessions/{project['lead_id']}",
            lambda data: "原服务的合成证据" in content(data),
        )
        store = app.state.store
        async with asyncio.timeout(5):
            while True:
                async with store.lock:
                    settled = await store._one(
                        "SELECT 1 FROM project_reports WHERE session_id=? AND review IS NOT NULL",
                        (job["id"],),
                    )
                if settled:
                    break
                await asyncio.sleep(0.025)
        assert set(hosts) == {"deepseek.test"}


async def test_long_valid_project_brief_keeps_chat_available(settings_factory: Callable) -> None:
    """Even the fallback byte counter should leave space for a short question."""
    async with workspace(settings_factory(), lambda _: reply("收到")) as (_, client):
        project = await create(client, goal="核对参数" * 450, memory="项目决定" * 1450)
        response = await client.post(
            "/chat", json={"session_id": project["lead_id"], "message": "今天需要做什么？"}
        )
        assert response.status_code == 200, response.text
        stored = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        assert stored["memory"] == project["memory"] and stored["goal"] == project["goal"]


async def test_direct_worker_failure_replaces_previous_result(settings_factory: Callable) -> None:
    def model(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["messages"][-1]["content"] == "再查一次":
            return httpx.Response(401, json={"error": "mock"})
        return reply("首轮结束")

    async with workspace(settings_factory(), model) as (app, client):
        project = await create(client)
        worker = await start(client, project)
        await wait_for(
            client, f"/sessions/{project['lead_id']}", lambda d: "首轮结束" in content(d)
        )
        failed = await client.post(
            "/chat", json={"session_id": worker["id"], "message": "再查一次"}
        )
        assert failed.status_code >= 400
        await app.state.project_service.drain()
        overview = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        assert overview["threads"][0]["status"] == "failed"
