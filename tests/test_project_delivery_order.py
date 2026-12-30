"""Project mailbox and queue races with isolated stores and synthetic providers."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from test_agent_backends import FakeCodex, no_provider
from test_agent_backends import fake_codex as fake_codex
from test_project_lead import content, create, reply, start, wait_for, workspace
from test_project_messages import _note, _worker
from test_project_wakeup import _send, _status
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.adapters.codex import CodexBackend
from chemistry_agent.agents.runtime.checkpoint import current_checkpoint
from chemistry_agent.core.schemas import TokenUsage
from chemistry_agent.projects.reports import REVIEW_PROMPT


@pytest.mark.parametrize("restart", [False, True])
async def test_plain_notes_do_not_jump_over_previous_wakes(
    settings_factory: Callable, restart: bool
) -> None:
    settings = settings_factory(context_window_tokens=131072)
    prompts: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        prompts.append(content(json.loads(request.content)))
        return reply(f"完成第 {len(prompts)} 轮")

    async def verify(app: FastAPI, client: httpx.AsyncClient) -> None:
        service = app.state.project_service
        await service.drain()
        await _status(client, url, notes[3])
        await service.drain()
        history = (await client.get(f"/sessions/{lead}")).json()["messages"]
        events = [m["task_event"] for m in history if "task_event" in m]
        assert events == [f"project-message:{note['id']}" for note in notes]
        assert [m["content"] for m in history if "task_event" not in m] == [
            "完成第 1 轮",
            "完成第 2 轮",
        ]
        assert history[2]["content"] == "完成第 1 轮"
        assert history[5]["content"] == "完成第 2 轮"
        assert len(prompts) == 2
        assert prompts[0].count("最初备注") == 1 and "第二次唤醒" not in prompts[0]
        assert "中间备注" not in prompts[0] and "最后备注" not in prompts[0]
        assert prompts[1].count("中间备注") == 1
        assert "最后备注" not in prompts[1]

    async with workspace(settings, model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        worker, lead = await _worker(app.state, project), project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        notes = []
        for i, text in enumerate(("最初备注", "第一次唤醒", "中间备注", "第二次唤醒", "最后备注")):
            body = {**_note(worker, lead, text), "wake": i in (1, 3)}
            notes.append(await _send(client, url, body))
        assert not prompts
        if not restart:
            await verify(app, client)
            return
    async with workspace(settings, model) as (app, client):
        await verify(app, client)


async def test_orphaned_user_receipt_cannot_stall_following_project_wake(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        calls.append(current_checkpoint.get().identifier)
        return reply(f"完成第 {len(calls)} 轮")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        service, queue = app.state.project_service, app.state.chat_queue
        await service.close()
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        key = str(uuid4())
        body = {"session_id": lead, "request_id": key, "message": "先检查参考态"}
        # Simulate disconnect at the point between commit and task creation.
        with monkeypatch.context() as paused:
            paused.setattr(queue, "schedule", lambda *args: None)
            assert (await client.post("/chat/requests", json=body)).status_code == 202
        assert key not in queue.live
        edit = f"/sessions/{lead}/chat-requests/{key}"
        change = {"previous": body["message"], "message": "改为检查气相参考态"}
        assert (await client.patch(edit, json=change)).status_code == 200
        assert (await client.post("/chat/requests", json=body)).status_code == 409
        updated = {**body, "message": change["message"]}
        assert (await client.post("/chat/requests", json=updated)).json()["status"] == "queued"
        url = f"/api/projects/{project['id']}/messages"
        note = await _send(client, url, {**_note(worker, lead, "再核对数值"), "wake": True})
        await service.drain()
        assert key in queue.live or key in calls
        await _status(client, url, note)
        await service.drain()
        assert calls == [key, note["request_id"]]
        lead_history = content((await client.get(f"/sessions/{lead}")).json())
        assert lead_history.count(change["message"]) == 1 and body["message"] not in lead_history


async def test_queued_assignment_never_advertises_an_editable_origin(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("无需调用模型")) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        worker = await start(client, project)
        path = f"/sessions/{worker['id']}/chat-requests"
        receipt = (await client.get(path)).json()["requests"][0]
        assert receipt["id"] == worker["request_id"] and receipt["status"] == "queued"
        assert not receipt["editable"]
        changed = {"previous": receipt["body"]["message"], "message": "更换分派内容"}
        assert (await client.patch(f"{path}/{receipt['id']}", json=changed)).status_code == 409


async def test_unexpected_model_cancellation_releases_next_receipt_without_restart(
    settings_factory: Callable,
) -> None:
    entered = asyncio.Event()
    calls: list[str] = []

    async def model(request: httpx.Request) -> httpx.Response:
        calls.append(current_checkpoint.get().identifier)
        if len(calls) == 1:
            entered.set()
            await asyncio.Event().wait()
        return reply("第二轮收到")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        first = await _send(client, url, {**_note(lead, worker, "第一轮"), "wake": True})
        await asyncio.wait_for(entered.wait(), 3)
        second = await _send(client, url, {**_note(lead, worker, "第二轮"), "wake": True})
        # An individual task can be cancelled independently of server shutdown
        # or a user stop (which has already committed a terminal receipt).
        task = app.state.chat_queue.request_tasks[first["request_id"]]
        task.cancel()
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 3)
        receipts = (await client.get(f"/sessions/{worker}/chat-requests")).json()
        assert receipts["requests"][0]["status"] == "failed"
        await _status(client, url, second)
        await app.state.project_service.drain()
        history = (await client.get(f"/sessions/{lead}")).json()
        assert content(history).count("回合失败") == 1
        assert content(history).count("第二轮收到") == 1
    async with workspace(settings, model) as (app, client):
        await app.state.project_service.drain()
        assert calls == [first["request_id"], second["request_id"]]
        assert (await client.get(f"/sessions/{lead}")).json() == history


async def test_platform_event_does_not_suppress_eligible_worker_review(
    settings_factory: Callable,
) -> None:
    summaries: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        if messages[0]["content"] == REVIEW_PROMPT:
            summaries.append(messages[-1]["content"])
            return reply("主对话复核完成")
        return reply("可复核的线程结果")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        service, queue = app.state.project_service, app.state.chat_queue
        await service.close()
        project = await create(client, auto_review=True)
        job = await start(client, project)
        await queue.recover(app, job["request_id"])
        await asyncio.wait_for(asyncio.gather(*queue.tasks), 5)
        # A platform event has no original model destination, so it must be
        # delivered verbatim without ever entering another report's inference.
        assert await app.state.store.append_task_report(job["id"], "fixture-event", "平台原文")
        for _ in range(2):
            await service.drain()
            await asyncio.wait_for(asyncio.gather(*service.reviews.values()), 5)
        history = (await client.get(f"/sessions/{project['lead_id']}")).json()
        assert content(history).count("平台原文") == 1
        assert content(history).count("可复核的线程结果") == 1
        assert len(summaries) == 1
        assert "可复核的线程结果" in summaries[0] and "平台原文" not in summaries[0]
        assert content(history).count("主对话复核完成") == 1
    async with workspace(settings, model) as (app, client):
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{project['lead_id']}")).json() == history
        assert len(summaries) == 1


async def test_review_respects_current_model_limit_and_preserves_raw_report(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    reviews: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        if messages[0]["content"] == REVIEW_PROMPT:
            reviews.append(messages[-1]["content"])
            return reply("不应发送超出容量的请求")
        return reply("已复核力的单位 eV/Å")

    settings = settings_factory(context_window_tokens=131072)

    async def small_window() -> int:
        return settings.deepseek_max_tokens + 128

    async with workspace(settings, model) as (app, client):
        service, queue = app.state.project_service, app.state.chat_queue
        await service.close()
        project = await create(client, auto_review=True, memory="既有项目记录 " * 300)
        job = await start(client, project)
        await queue.recover(app, job["request_id"])
        await asyncio.wait_for(asyncio.gather(*queue.tasks), 5)
        monkeypatch.setattr(app.state.provider, "context_window", small_window)
        await service.drain()
        await asyncio.wait_for(asyncio.gather(*service.reviews.values()), 5)
        history = (await client.get(f"/sessions/{project['lead_id']}")).json()
        assert content(history).count("已复核力的单位 eV/Å") == 1
        assert not reviews


@pytest.mark.parametrize("mode", ["wake", "long_question", "long_correction"])
async def test_review_after_restart_keeps_latest_user_correction_within_budget(
    settings_factory: Callable, mode: str
) -> None:
    excerpts: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        if messages[0]["content"] == REVIEW_PROMPT:
            excerpts.append(json.loads(messages[-1]["content"])["latest_user_excerpt"])
            return reply("已复核条件")
        return reply("提供算例")

    settings = settings_factory(context_window_tokens=131072)
    question = "" if mode == "wake" else "检查吸附模型 " + "说明" * 1000
    correction = "更正参考态 " + ("参数" * 1200 if mode == "long_correction" else "") + "采用 G17"
    async with workspace(settings, model) as (app, client):
        project = await create(client, auto_review=True)
        store, lead = app.state.store, project["lead_id"]
        run, _ = await store.begin_run(lead)
        # A wake persists real user steering with an empty content field.
        turn = {"role": "user", "content": question, "guidance": ["暂用 G00", correction]}
        await store.complete_run(
            lead, run, [turn, {"role": "assistant", "content": "收到"}], "收到", [], TokenUsage()
        )
    async with workspace(settings, model) as (_, client):
        await start(client, project)
        await wait_for(client, f"/sessions/{lead}", lambda data: "已复核条件" in content(data))
        assert len(excerpts) == 1
        assert len(excerpts[0]) <= 1600
        assert "更正参考态" in excerpts[0] and "采用 G17" in excerpts[0]
        if mode == "long_question":
            assert "检查吸附模型" in excerpts[0]


def _record_native(monkeypatch: pytest.MonkeyPatch, answer: str, *, lost: bool) -> list[str]:
    """Drive the real native adapter with a local, read-only scripted exchange."""
    starts: list[str] = []
    original = FakeCodex.request

    async def request(rpc: FakeCodex, method: str, params: dict) -> dict:
        if method != "turn/start":
            return await original(rpc, method, params)
        starts.append(params["clientUserMessageId"])
        if lost:
            await rpc.events.put({"transport_error": "disconnect"})
        else:
            await rpc.events.put(
                {
                    "id": "one",
                    "method": "item/tool/call",
                    "params": {"callId": "lookup", "tool": "project_overview", "arguments": {}},
                }
            )
        return {"turn": {"id": "turn-1"}}

    async def send(rpc: FakeCodex, message: dict) -> None:
        assert message["result"]["success"]
        tokens = {"inputTokens": 20, "outputTokens": 7, "totalTokens": 27}
        await rpc.events.put(
            {
                "method": "thread/tokenUsage/updated",
                "params": {"tokenUsage": {"total": tokens, "last": tokens}},
            }
        )
        await rpc.events.put({"method": "item/agentMessage/delta", "params": {"delta": answer}})
        await rpc.events.put(
            {
                "method": "turn/completed",
                "params": {"turn": {"id": "turn-1", "status": "completed"}},
            }
        )

    monkeypatch.setattr(FakeCodex, "request", request)
    monkeypatch.setattr(FakeCodex, "send", send)
    return starts


@pytest.mark.usefixtures("fake_codex")
@pytest.mark.parametrize(
    "kind",
    [
        "wake",
        "assignment",
        "direct",
        "lost_response",
        "stopped",
        "corrupt",
        "false_user",
        "wrong_tool",
        "pending_tool",
    ],
)
async def test_native_result_committed_before_chat_history_recovers_without_resending(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    """Stop after the native delivery commit but before the chat commit."""
    settings = settings_factory(context_window_tokens=131072)
    task, answer = "核对构型 Q-81", "已核对原生结果 B-17"
    reference = "原始参考值 ΔE=-0.32 eV"
    saved = asyncio.Event()
    starts = _record_native(monkeypatch, answer, lost=kind == "lost_response")

    async def pause_before_history(*args: object, **kwargs: object) -> None:
        saved.set()
        await asyncio.Event().wait()

    async with workspace(settings, no_provider) as (app, client):
        project = await create(client)
        worker, lead = await _worker(app.state, project), project["lead_id"]
        choice = await client.put(
            f"/api/agents/sessions/{worker}", json={"backend": "codex", "permission": "user"}
        )
        assert choice.status_code == 200, choice.text
        store = app.state.store
        monkeypatch.setattr(store, "complete_run", pause_before_history)
        url = f"/api/projects/{project['id']}/messages"
        if kind == "assignment":
            job = await start(client, project, task=task, thread_id=worker)
        elif kind == "direct":
            job = {
                "request_id": str(uuid4()),
                "session_id": worker,
                "message": task,
                "context": reference,
            }
            response = await client.post("/chat/requests", json=job)
            assert response.status_code == 202 and response.json()["id"] == job["request_id"]
        else:
            body = {**_note(lead, worker, task), "wake": True}
            job = await _send(client, url, body)
        identifier = job["request_id"]
        if kind == "lost_response":
            await _status(client, url, job, "uncertain")
        else:
            await asyncio.wait_for(saved.wait(), 4)
        async with store.lock:
            row = await store._one(
                "SELECT d.state,d.result,d.run_id FROM backend_deliveries d "
                "JOIN agent_bindings b ON b.session_id=d.session_id AND b.backend=d.backend "
                "JOIN chat_requests q ON q.id=? AND q.run_id=d.run_id "
                "AND q.session_id=d.session_id "
                "WHERE d.id=? AND d.session_id=? AND d.backend='codex'",
                (identifier, f"Checkpoint:{identifier}", worker),
            )
        if kind == "lost_response":
            assert row["state"] == "uncertain"
        else:
            assert row["state"] == "completed"
            result = json.loads(row["result"])
            assert [m["role"] for m in result["tail"]] == ["assistant", "tool", "assistant"]
            assert result["tail"][-1]["content"] == answer
            assert [call["name"] for call in result["calls"]] == ["project_overview"]
        if kind in {"corrupt", "false_user", "wrong_tool", "pending_tool"}:
            if kind == "wrong_tool":
                result["tail"][1]["tool_call_id"] = "another-turn"
            elif kind == "pending_tool":
                result["tail"][-1]["tool_calls"] = result["tail"][0]["tool_calls"]
            else:
                result["tail"].insert(0, {"role": "user", "content": "伪造用户内容"})
            damaged = '{"tail":' if kind == "corrupt" else json.dumps(result)
            async with store.transaction():
                await store.db.execute(
                    "UPDATE backend_deliveries SET result=? WHERE id=?",
                    (damaged, f"Checkpoint:{identifier}"),
                )
        if kind == "stopped":
            stopped = await client.post(
                f"/api/projects/{project['id']}/threads/{worker}/stop",
                json={"request_id": identifier},
            )
            assert stopped.json()["status"] == "uncertain"
        assert len(starts) == 1

    # The original native host need not be available to restore a durable reply.
    monkeypatch.setattr(CodexBackend, "executable", staticmethod(lambda _: None))
    uncertain = kind in {
        "lost_response",
        "stopped",
        "corrupt",
        "false_user",
        "wrong_tool",
        "pending_tool",
    }
    async with workspace(settings, no_provider) as (app, client):
        page = await wait_for(
            client,
            f"/sessions/{worker}/chat-requests",
            lambda data: data["requests"][0]["status"] not in ("queued", "running"),
        )
        receipt = page["requests"][0]
        assert receipt["status"] == ("uncertain" if uncertain else "completed")
        assert receipt["id"] == identifier
        assert receipt["run_id"] == row["run_id"]
        await app.state.project_service.drain()
        history = (await client.get(f"/sessions/{worker}")).json()
        reports = (await client.get(f"/sessions/{lead}")).json()
        assert content(history).count(task) == 1
        if kind == "direct":
            user = [m["content"] for m in history["messages"] if m["role"] == "user"]
            assert user == [
                f"{task}\n\n<user_provided_reference>\n{reference}\n</user_provided_reference>"
            ]
            retry = await client.post("/chat/requests?retry=true", json=job)
            assert retry.json()["status"] == "completed"
        elif kind != "assignment":
            assert not any(m["role"] == "user" for m in history["messages"])
            assert (await _send(client, url, body))["request_id"] == identifier
        if uncertain:
            assert answer not in content(history) and "结果待核对" in content(reports)
        else:
            assert content(history).count(answer) == content(reports).count(answer) == 1
            assert "结果待核对" not in content(reports)
            assert sum(m["role"] == "tool" for m in history["messages"]) == 1
            run = (await client.get(f"/runs/{receipt['run_id']}")).json()
            assert run["status"] == "completed" and not run["error_code"]
            assert run["usage"]["total_tokens"] == 27
            assert [call["name"] for call in run["tool_calls"]] == ["project_overview"]
    async with workspace(settings, no_provider) as (app, client):
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{worker}")).json() == history
        assert (await client.get(f"/sessions/{lead}")).json() == reports
        assert len(starts) == 1
