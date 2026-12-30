"""Fault injection around project handoffs. Only temporary stores and simulated inference."""

import asyncio
import json
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, start, wait_for, workspace

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.model_settings import ModelSettings
from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.compute.hosts.registry import AgentInstance
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.settings_tools import configuration_grant
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import TokenUsage
from chemistry_agent.projects import dispatch as project_dispatch
from chemistry_agent.projects import reports as project_reports
from chemistry_agent.projects.scope import current_project


async def _receipt(client: httpx.AsyncClient, worker: dict, statuses: set[str]) -> dict:
    path = f"/sessions/{worker['id']}/chat-requests"
    key = worker["request_id"]
    data = await wait_for(
        client,
        path,
        lambda d: any(q["id"] == key and q["status"] in statuses for q in d["requests"]),
    )
    return next(q for q in data["requests"] if q["id"] == key)


async def test_late_backend_result_cannot_revive_stopped_turn(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A backend or library can return a buffered response after observing cancellation."""
    began = asyncio.Event()

    async def delayed(messages: list[dict], progress: object, **kwargs: object) -> dict:
        began.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            answer = "迟到的结果"
            return {
                "messages": [*messages, {"role": "assistant", "content": answer}],
                "answer": answer,
                "tool_calls": [],
                "usage": TokenUsage(),
            }

    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        monkeypatch.setattr(app.state.agent_backends, "run", delayed)
        project = await create(client)
        worker = await start(client, project)
        await asyncio.wait_for(began.wait(), 3)
        key = worker["request_id"]
        task = app.state.chat_queue.request_tasks[key]
        path = f"/api/projects/{project['id']}/threads/{worker['id']}/stop"
        result = await client.post(path, json={"request_id": key})
        assert result.status_code == 200 and result.json()["status"] == "stopped"
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 3)
        final = await _receipt(client, worker, {"completed", "withdrawn", "uncertain"})
        assert final["status"] == "withdrawn"
        assert "迟到的结果" not in content((await client.get(f"/sessions/{worker['id']}")).json())
        assert not (await client.get(f"/sessions/{worker['id']}/chat-requests")).json()[
            "active_run_id"
        ]


async def test_direct_followup_cannot_overtake_committed_handoff(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Delay the project service between commit and scheduling a worker's first receipt."""
    admitted, release = asyncio.Event(), asyncio.Event()
    first_id = str(uuid4())
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content)["messages"][-1]["content"])
        return reply("已记录")

    async with workspace(settings_factory(), model) as (app, client):
        queue = app.state.chat_queue
        recover = queue.recover

        async def delayed(host: object, identifier: str | None = None) -> None:
            if identifier == first_id:
                admitted.set()
                await release.wait()
            await recover(host, identifier)

        monkeypatch.setattr(queue, "recover", delayed)
        project = await create(client)
        worker = await start(client, project, task="核对桥位", request_id=first_id)
        try:
            await asyncio.wait_for(admitted.wait(), 3)
            followup = {
                "session_id": worker["id"],
                "message": "改为顶位",
                "request_id": str(uuid4()),
            }
            assert (await client.post("/chat/requests", json=followup)).status_code == 202
        finally:
            release.set()
        await _receipt(client, worker, {"completed"})
        await _receipt(client, {**worker, "request_id": followup["request_id"]}, {"completed"})
        assert seen == ["核对桥位", "改为顶位"]


async def test_disconnect_while_waiting_for_approval_never_replays_tool(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(context_window_tokens=131072)
    inference = []

    def model(request: httpx.Request) -> httpx.Response:
        inference.append(request)
        return reply("", ("project_library", {}))

    async with workspace(settings, model) as (app, client):
        project = await create(client)
        worker = await start(client, project)
        broker = app.state.agent_backends.approvals
        path = f"/api/projects/{project['id']}/overview"
        await wait_for(client, path, lambda data: data["threads"][0]["pending_approval"])
        waiting = await broker.list_pending(worker["id"])
        assert len(waiting) == 1 and waiting[0]["title"].endswith("project_library")
        approval_id = waiting[0]["id"]
        await app.state.project_service.drain()
        await app.state.project_service.drain()
        lead = f"/sessions/{project['lead_id']}"
        assert content((await client.get(lead)).json()).count("有操作请求批准") == 1
    async with workspace(settings, model) as (app, client):
        broker = app.state.agent_backends.approvals
        receipt = await _receipt(client, worker, {"failed", "uncertain", "completed"})
        assert receipt["status"] == "uncertain"
        assert not await broker.list_pending(worker["id"])
        with pytest.raises(AgentError, match="已结束"):
            await broker.resolve(worker["id"], approval_id, True)
        retry = {"request_id": worker["request_id"], **receipt["body"]}
        response = await client.post("/chat/requests?retry=true", json=retry)
        assert response.json()["status"] == "uncertain"
        await app.state.project_service.drain()
        state = (await client.get(path)).json()["threads"][0]
        assert state["status"] == "uncertain" and not state["pending_approval"]
        assert len(inference) == 1


@pytest.mark.parametrize("command", ["/auto fixture", "/shell mock", "/configure"])
async def test_failed_delegate_retry_preserves_no_grants_across_restart(
    settings_factory: Callable,
    command: str,
) -> None:
    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    grants = []

    def model(request: httpx.Request) -> httpx.Response:
        grants.append((shell_grant.get(), auto_queue.get(), configuration_grant.get()))
        if len(grants) == 1:
            return httpx.Response(401, json={"error": "mock"})
        return reply("仍需用户确认")

    async with workspace(settings, model) as (_, client):
        project = await create(client)
        worker = await start(client, project, task=command)
        failed = await _receipt(client, worker, {"failed"})
    async with workspace(settings, model) as (_, client):
        request = {**failed["body"], "request_id": worker["request_id"]}
        responses = await asyncio.gather(
            *(client.post("/chat/requests?retry=true", json=request) for _ in range(3))
        )
        assert all(response.status_code == 202 for response in responses)
        await _receipt(client, worker, {"completed"})
        assert grants == [(None, None, False)] * 2
        await wait_for(
            client, f"/sessions/{project['lead_id']}", lambda d: "仍需用户确认" in content(d)
        )


async def test_removed_project_cannot_retry_assignment_as_ordinary_chat(
    settings_factory: Callable,
) -> None:
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(401, json={"error": "fixture"})
        return reply("新的普通对话")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (_, client):
        project = await create(client)
        worker = await start(client, project, task="仅查看算例")
        failed = await _receipt(client, worker, {"failed"})
        result = await client.delete(
            f"/api/projects/{project['id']}", params={"revision": project["revision"]}
        )
        assert result.status_code == 204
    async with workspace(settings, model) as (_, client):
        request = {**failed["body"], "request_id": worker["request_id"]}
        stale = await client.post("/chat/requests?retry=true", json=request)
        assert stale.status_code == 409 and "project_removed" in stale.text
        assert len(calls) == 1
        fresh = await client.post(
            "/chat", json={"session_id": worker["id"], "message": "查看当前对话"}
        )
        assert fresh.status_code == 200 and len(calls) == 2


@pytest.mark.parametrize("try_another", [False, True])
async def test_resume_lead_after_worker_already_returned_uses_existing_handoff(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
    try_another: bool,
) -> None:
    monkeypatch.setattr(project_dispatch, "MAX_PER_TURN", 1)
    settings = settings_factory(context_window_tokens=131072)
    blocked, worker_done = asyncio.Event(), asyncio.Event()
    calls, resumed = [], []

    async def model(request: httpx.Request) -> httpx.Response:
        scope = current_project.get()
        message = json.loads(request.content)["messages"][-1]
        calls.append((scope.role, message["role"]))
        if scope.role == "worker":
            worker_done.set()
            return reply("已保存原始记录")
        if message["role"] == "user":
            return reply("", ("project_delegate", {"title": "桥位", "task": "核对输入"}))
        if not blocked.is_set():
            blocked.set()
            await asyncio.Event().wait()
        resumed.append(json.loads(message["content"]))
        if try_another and len(resumed) == 1:
            return reply("", ("project_delegate", {"title": "额外线程", "task": "其他资料"}))
        return reply("继续已交办任务")

    async with workspace(settings, model) as (_, client):
        project = await create(client)
        lead = project["lead_id"]
        path = f"/api/projects/{project['id']}/overview"
        turn = {"session_id": lead, "message": "核对桥位", "request_id": str(uuid4())}
        assert (await client.post("/chat/requests", json=turn)).status_code == 202
        await asyncio.wait_for(asyncio.gather(blocked.wait(), worker_done.wait()), 4)
        status = await wait_for(client, path, lambda d: d["threads"][0]["status"] == "completed")
        worker = status["threads"][0]["id"]
    async with workspace(settings, model) as (app, client):
        await _receipt(client, {"id": lead, "request_id": turn["request_id"]}, {"completed"})
        await app.state.project_service.drain()
        history = await wait_for(
            client, f"/sessions/{lead}", lambda d: "已保存原始记录" in content(d)
        )
        assert content(history).count("已保存原始记录") == 1
        assert content(history).count("继续已交办任务") == 1
        if try_another:
            assert resumed[-1].get("error") == "project_turn_limit", resumed
        assert [item["id"] for item in (await client.get(path)).json()["threads"]] == [worker]
        assert calls.count(("worker", "user")) == calls.count(("lead", "user")) == 1


async def test_disabled_native_lead_is_not_invoked_for_automatic_review(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A stored binding can remain byte-identical after a user disables the instance."""
    started, release = asyncio.Event(), asyncio.Event()
    reviews = []

    async def model(request: httpx.Request) -> httpx.Response:
        started.set()
        await release.wait()
        return reply("核对完成")

    async def fake_review(*args: object) -> str:
        reviews.append(args)
        return "不应调用"

    monkeypatch.setattr(project_reports, "native_side_answer", fake_review)
    async with workspace(settings_factory(), model) as (app, client):
        store = app.state.store
        hosting = app.state.agent_backends.hosting
        instance = AgentInstance(
            id="fixture", name="fixture", backend="codex", executable="/simulated/codex"
        )
        hosting.save(instance)
        project = await create(client, auto_review=True)
        config = BackendSettings(instance_id=instance.id, codex_executable=instance.executable)
        async with store.transaction():
            await store.db.execute(
                "UPDATE agent_bindings SET backend='codex',config=? WHERE session_id=?",
                (config.model_dump_json(), project["lead_id"]),
            )
        job = await start(client, project, instance_id="local-builtin")
        await asyncio.wait_for(started.wait(), 3)
        hosting.save(instance.model_copy(update={"enabled": False}))
        release.set()
        await _receipt(client, job, {"completed"})
        await wait_for(
            client, f"/sessions/{project['lead_id']}", lambda d: "核对完成" in content(d)
        )
        for _ in range(160):
            async with store.lock:
                row = await store._one(
                    "SELECT review FROM project_reports WHERE session_id=?", (job["id"],)
                )
            if row and row["review"] is not None:
                break
            await asyncio.sleep(0.02)
        assert not reviews
        assert row and row["review"] == "skipped"


async def test_unscheduled_handoff_rejects_changed_provider_on_process_restart(
    settings_factory: Callable,
) -> None:
    settings, calls = settings_factory(), []

    def model(request: httpx.Request) -> httpx.Response:
        calls.append(request.url)
        return reply("不应发送")

    async with workspace(settings, model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        worker = await start(client, project)
        app.state.provider.store.save(
            None,
            ModelSettings(
                provider="deepseek",
                model="test",
                base_url="https://other.test/v1",
                api_key="fixture",
            ),
        )
    async with workspace(settings, model) as (_, client):
        receipt = await _receipt(client, worker, {"failed"})
        assert "地址已改变" in receipt["error"]
        await wait_for(
            client, f"/sessions/{project['lead_id']}", lambda d: "地址已改变" in content(d)
        )
        assert not calls


async def test_pending_file_approval_cannot_be_repointed(
    settings_factory: Callable,
    tmp_path: Path,
) -> None:
    """A pending approval for a relative path must not cross a change of the project root."""
    original, replacement = tmp_path / "original", tmp_path / "replacement"
    original.mkdir()
    replacement.mkdir()
    (original / "POSCAR").write_text("bridge")
    (replacement / "POSCAR").write_text("new-root-data")
    observed = []

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply("", ("project_files", {"action": "read", "path": "POSCAR"}))
        observed.append(json.loads(last["content"]))
        return reply("检查结束")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client, directory=str(original))
        worker = await start(client, project)
        url = f"/api/projects/{project['id']}/overview"
        await wait_for(client, url, lambda d: d["threads"][0]["pending_approval"])
        broker = app.state.agent_backends.approvals
        pending = await broker.list_pending(worker["id"])
        assert len(pending) == 1 and pending[0]["title"].endswith("project_files")
        edit = await client.put(
            url,
            json={
                "name": project["name"],
                "revision": project["revision"],
                "directory": str(replacement),
            },
        )
        assert edit.status_code in {200, 409}
        await broker.resolve(worker["id"], pending[0]["id"], True)
        await _receipt(client, worker, {"completed"})
        assert observed and all(page.get("text") != "new-root-data" for page in observed)


async def test_live_direct_turn_does_not_offer_stop_for_different_receipt(
    settings_factory: Callable,
) -> None:
    """A direct HTTP turn has no queue receipt. Never stop the next item on its behalf."""
    started, release = asyncio.Event(), asyncio.Event()

    async def model(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["messages"][-1]["content"] == "手动复核":
            started.set()
            await release.wait()
        return reply("已核验")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (_, client):
        project = await create(client)
        initial = await start(client, project)
        await _receipt(client, initial, {"completed"})
        direct = asyncio.create_task(
            client.post("/chat", json={"session_id": initial["id"], "message": "手动复核"})
        )
        try:
            await asyncio.wait_for(started.wait(), 3)
            queued = await start(client, project, task="排队等待的核对", thread_id=initial["id"])
            overview = (await client.get(f"/api/projects/{project['id']}/overview")).json()
            active = overview["threads"][0]
        finally:
            release.set()
            await asyncio.wait_for(direct, 4)
        await _receipt(client, queued, {"completed"})
        assert active["status"] == "running"
        assert active.get("request_id") not in {initial["request_id"], queued["request_id"]}


async def test_full_instructions_still_leave_capacity_for_first_question(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("收到")) as (_, client):
        project = await create(
            client,
            instructions="保留单位" * 975,
            goal="核对参数" * 450,
            memory="项目决定" * 1450,
        )
        response = await client.post(
            "/chat", json={"session_id": project["lead_id"], "message": "有什么待办？"}
        )
        assert response.status_code == 200, response.text
        stored = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        assert stored["instructions"] == project["instructions"]


async def test_saturated_project_cancels_only_waiting_worker_and_reuses_slot(
    settings_factory: Callable,
) -> None:
    """Exercise simultaneous admission, duplicate wake-ups and a stop before begin_run."""
    ready, release = asyncio.Event(), asyncio.Event()
    running, seen = set(), []
    peak = 0

    async def model(request: httpx.Request) -> httpx.Response:
        nonlocal peak
        session = current_project.get().session_id
        running.add(session)
        seen.append(session)
        peak = max(peak, len(running))
        if peak == 4:
            ready.set()
        try:
            await release.wait()
            return reply("核对完毕")
        finally:
            running.discard(session)

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        base = f"/api/projects/{project['id']}"
        limit = project_dispatch.MAX_OUTSTANDING
        try:
            await asyncio.gather(
                *(start(client, project, title=f"位点 {n}", task=f"核对 {n}") for n in range(limit))
            )
            await asyncio.wait_for(ready.wait(), 5)
            full = await client.post(
                f"{base}/threads",
                json={"request_id": str(uuid4()), "title": "额外", "task": "备选"},
            )
            assert full.status_code == 409 and full.json()["error"]["code"] == "project_full"
            rows = (await client.get(f"{base}/overview")).json()["threads"]
            waiting = next(item for item in rows if item["status"] == "queued")
            victim = waiting["id"]
            body = {"request_id": waiting["request_id"]}
            stopped = await client.post(f"{base}/threads/{victim}/stop", json=body)
            assert stopped.status_code == 200
            replacement = await start(client, project, title="替代位点")
            await asyncio.gather(*(app.state.project_service.drain() for _ in range(3)))
            assert peak == 4 and victim not in seen
        finally:
            release.set()
        result = await wait_for(
            client,
            f"{base}/overview",
            lambda d: all(row["status"] in {"completed", "stopped"} for row in d["threads"]),
        )
        assert len(result["threads"]) == limit + 1
        assert len(seen) == len(set(seen)) == limit and peak == 4
        assert victim not in seen and replacement["id"] in seen
        assert {row["id"] for row in result["threads"] if row["status"] == "stopped"} == {victim}


async def test_one_approval_cannot_authorize_another_session_or_a_second_action(
    settings_factory: Callable,
) -> None:
    received = []

    def model(request: httpx.Request) -> httpx.Response:
        message = json.loads(request.content)["messages"][-1]
        if message["role"] == "user":
            return reply("", ("project_library", {}))
        received.append(json.loads(message["content"]))
        return reply("完成核对")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        worker = await start(client, project)
        url = f"/api/projects/{project['id']}/overview"
        await wait_for(client, url, lambda d: d["threads"][0]["pending_approval"])
        broker = app.state.agent_backends.approvals
        approval = (await broker.list_pending(worker["id"]))[0]["id"]
        with pytest.raises(AgentError, match="已结束"):
            await broker.resolve(project["lead_id"], approval, True)
        results = await asyncio.gather(
            *(broker.resolve(worker["id"], approval, True) for _ in range(4)),
            return_exceptions=True,
        )
        assert results.count(None) == 1
        assert sum(isinstance(r, AgentError) and r.code == "approval_expired" for r in results) == 3
        await _receipt(client, worker, {"completed"})
        assert len(received) == 1 and received[0]["files"] == []
        assert not await broker.list_pending(worker["id"])
