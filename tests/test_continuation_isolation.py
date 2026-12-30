"""A menu wake must respect project scope, prior user turns and the original inbox."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from chemistry_agent.agents.runtime.checkpoint import current_checkpoint
from chemistry_agent.monitoring.desktop_wake import DesktopWake
from chemistry_agent.projects.reports import REVIEW_PROMPT
from chemistry_agent.projects.scope import current_project
from test_continuation_flow import launched
from test_project_continuation import enable, finish, outcome, scan
from test_project_lead import content, create, reply, start, wait_for
from test_project_messages import _note, _worker
from test_project_wakeup import _send, _status
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.desktop import DesktopSettings


@pytest.fixture
def desktop(settings_factory: Callable) -> DesktopSettings:
    return DesktopSettings(
        **settings_factory(
            automation_enabled=True, research_memory_enabled=False, slurm_history_hosts=""
        ).model_dump()
    )


def background(settings: DesktopSettings, project: dict, worker: str) -> DesktopWake:
    return DesktopWake(
        settings.monitor_folder,
        str(uuid4()),
        {str(uuid4())},
        {project["id"]},
        {project["lead_id"], worker},
    )


async def test_recovery_stops_at_first_user_turn_without_holding_any_slot(
    desktop: DesktopSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        scope = current_project.get()
        calls.append((scope.session_id, current_checkpoint.get().identifier, scope.generated))
        return reply("接续完成")

    async with launched(desktop, model) as (app, client):
        await app.state.project_service.close()
        monkeypatch.setattr(app.state.chat_queue, "schedule", lambda *args: None)
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        before = await _send(client, url, {**_note(worker, lead, "第一轮"), "wake": True})
        user = {"session_id": lead, "message": "先核对结构", "request_id": str(uuid4())}
        assert (await client.post("/chat/requests", json=user)).status_code == 202
        after = await _send(client, url, {**_note(worker, lead, "第二轮"), "wake": True})
        peer = await _send(client, url, {**_note(lead, worker, "独立任务"), "wake": True})
        other = await create(client, name="无关项目")
        other_worker = await _worker(app.state, other)
        other_url = f"/api/projects/{other['id']}/messages"
        unrelated = await _send(
            client, other_url, {**_note(other_worker, other["lead_id"]), "wake": True}
        )
        assert not calls

    wake = background(desktop, project, worker)
    async with launched(desktop, model, wake) as (app, client):
        queue = app.state.chat_queue
        await _status(client, url, before)
        await _status(client, url, peer)
        await asyncio.wait_for(asyncio.gather(*queue.tasks), 3)
        await queue.recover(app, after["request_id"])
        await queue.recover(app, unrelated["request_id"])
        await app.state.project_service.drain()
        await _status(client, url, after, "queued")
        await _status(client, other_url, unrelated, "queued")
        assert not queue.tasks and not queue.live
        assert await queue.background_blocked(wake.projects)
        assert not await queue.background_blocked({other["id"]})
        assert (await client.get("/__desktop/monitor")).text == "approval"
        assert set(calls) == {
            (lead, before["request_id"], True),
            (worker, peer["request_id"], True),
        }
        assert (await client.get("/__desktop/start")).status_code == 303
        await _status(client, url, after)
        await _status(client, other_url, unrelated)
        assert not await queue.background_blocked(wake.projects)
        assert [item[1:] for item in calls if item[0] == lead] == [
            (before["request_id"], True),
            (user["request_id"], False),
            (after["request_id"], True),
        ]
        assert len(calls) == 5


async def test_new_follow_waiting_behind_user_turn_can_signal_before_dispatch(
    desktop: DesktopSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with launched(desktop, lambda _: reply("未运行")) as (app, client):
        state = app.state
        await state.project_service.close()
        monkeypatch.setattr(state.chat_queue, "schedule", lambda *args: None)
        project = await create(client)
        await enable(state, project)
        user = {"session_id": project["lead_id"], "message": "更正", "request_id": str(uuid4())}
        assert (await client.post("/chat/requests", json=user)).status_code == 202
        assert not await state.chat_queue.background_blocked({project["id"]})
        event = (await scan(state, project, outcome(project, "732")))[0]
        assert event["status"] == "observed" and not event["request_id"]
        assert await state.chat_queue.background_blocked({project["id"]})


async def test_mail_reports_and_approval_notices_stay_in_waking_projects(
    desktop: DesktopSettings,
) -> None:
    async with launched(desktop, lambda _: reply("未运行")) as (app, client):
        state = app.state
        service = state.project_service
        await service.close()
        approval_tasks = []
        try:
            projects = [await create(client, name=name, auto_review=True) for name in ("甲", "乙")]
            workers = []
            for project in projects:
                worker = await _worker(state, project)
                workers.append(worker)
                run, _ = await state.store.begin_run(worker)
                await finish(state.store, worker, run)
                await _send(
                    client,
                    f"/api/projects/{project['id']}/messages",
                    _note(worker, project["lead_id"], "被动消息"),
                )
                broker = state.agent_backends.approvals
                approval_tasks.append(
                    asyncio.create_task(broker.ask(worker, str(uuid4()), {"title": "核对权限"}))
                )
                await wait_for(
                    client, f"/api/agents/sessions/{worker}/approvals", lambda d: d["items"]
                )
            wake = background(desktop, projects[0], workers[0])
            state.desktop_wake = wake
            await service.drain()
            assert not service.reviews
            ids = [p["lead_id"] for p in projects]
            assert not (await client.get(f"/sessions/{ids[1]}")).json()["messages"]
            assert await wake.status(state) == "approval"
            assert wake.attention == workers[0]
            await wake.foreground(app)
            await service.drain()
            for lead in ids:
                history = content((await client.get(f"/sessions/{lead}")).json())
                for label in ("被动消息", "原回复", "请求批准"):
                    assert history.count(label) == 1
            assert all(not task.done() for task in approval_tasks)
        finally:
            for task in approval_tasks:
                task.cancel()
            await asyncio.gather(*approval_tasks, return_exceptions=True)


async def test_explicit_lead_wake_does_not_also_call_auto_review(desktop: DesktopSettings) -> None:
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        if messages[0]["content"] == REVIEW_PROMPT:
            seen.append("review")
            return reply("重复评审")
        scope = current_project.get()
        seen.append(scope.role)
        if scope.role == "lead":
            return reply("主对话已接续")
        if messages[-1]["role"] == "user":
            args = {"to_thread_id": scope.lead_id, "message": "核对本次作业", "wake": True}
            return reply("", ("project_message", args))
        return reply("正式回报")

    async with launched(desktop, model) as (app, client):
        service, queue = app.state.project_service, app.state.chat_queue
        await service.close()
        project = await create(client, auto_review=True)
        job = await start(client, project)
        app.state.desktop_wake = background(desktop, project, job["id"])
        for _ in range(3):
            await service.drain()
            await asyncio.wait_for(asyncio.gather(*queue.tasks, *service.reviews.values()), 5)
        assert seen == ["worker", "worker", "lead"]
        history = content((await client.get(f"/sessions/{project['lead_id']}")).json())
        assert history.count("正式回报") == history.count("主对话已接续") == 1
