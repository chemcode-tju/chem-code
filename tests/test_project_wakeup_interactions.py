"""Interaction boundaries across project wakeups. Real API, temporary SQLite, mock model."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, wait_for, workspace
from test_project_messages import _note, _worker
from test_project_wakeup import _send, _status
from test_project_wakeup import isolate_workbench as isolate_workbench
from test_user_questions import ASK


async def _question(client: httpx.AsyncClient, session: str) -> str:
    history = (await client.get(f"/sessions/{session}")).json()["messages"]
    result = json.loads(next(m["content"] for m in reversed(history) if m["role"] == "tool"))
    assert result["status"] == "awaiting_user"
    return result["question_id"]


async def _attention(client: httpx.AsyncClient, session: str) -> list[str]:
    attention = await client.get("/api/chat/attention")
    assert attention.status_code == 200
    return [
        item["id"]
        for item in attention.json()["items"]
        if item["session"] == session and item["kind"] == "question"
    ]


async def _wait_for_answer(client: httpx.AsyncClient, session: str, key: str) -> None:
    await wait_for(
        client,
        f"/sessions/{session}/chat-requests",
        lambda d: any(q["id"] == key and q["status"] == "completed" for q in d["requests"]),
    )


async def test_first_wakeup_can_ask_before_any_user_chat_and_resume_once(
    settings_factory: Callable,
) -> None:
    prompts = []

    def model(request: httpx.Request) -> httpx.Response:
        prompts.append(json.loads(request.content))
        if len(prompts) == 1:
            return reply("", ("ask_user_question", {"questions": [ASK]}))
        return reply("已记录所选位点")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        wake = await _send(client, url, {**_note(worker, lead, "请确认位点"), "wake": True})
        await _status(client, url, wake)
        key = await _question(client, lead)
        passive = await _send(client, url, _note(worker, lead, "附注，不需回复"))
        await app.state.project_service.drain()
        history = (await client.get(f"/sessions/{lead}")).json()["messages"]
        assert all(m["role"] != "user" for m in history)
        assert any(m.get("task_event") == f"project-message:{passive['id']}" for m in history)

    async with workspace(settings, model) as (_, client):
        path = f"/sessions/{lead}/questions/{key}/answer"
        assert await _attention(client, lead) == [key]
        answer = {"answers": [{"id": "sites", "selected": ["bridge"], "custom": "仅第一轮"}]}
        assert (await client.post(path.replace(lead, worker), json=answer)).status_code == 404
        first, duplicate = await asyncio.gather(
            client.post(path, json=answer), client.post(path, json=answer)
        )
        assert first.status_code == duplicate.status_code == 202, first.text
        await _wait_for_answer(client, lead, key)
        assert not await _attention(client, lead)
        assert (await client.post(path, json=answer)).status_code == 202
        changed = {"answers": [{"id": "sites", "selected": ["top"]}]}
        assert (await client.post(path, json=changed)).status_code == 409
        assert len(prompts) == 2
        assert "bridge；仅第一轮" in prompts[-1]["messages"][-1]["content"]


@pytest.mark.parametrize("new_question", [False, True])
async def test_completed_wakeup_supersedes_older_question_after_restart(
    settings_factory: Callable, new_question: bool
) -> None:
    prompts = []

    def model(request: httpx.Request) -> httpx.Response:
        prompts.append(json.loads(request.content))
        if len(prompts) == 1 or (len(prompts) == 2 and new_question):
            return reply("", ("ask_user_question", {"questions": [ASK]}))
        return reply("这一轮已结束")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        first = await client.post("/chat", json={"session_id": lead, "message": "位点待定"})
        assert first.status_code == 200, first.text
        old = await _question(client, lead)
        url = f"/api/projects/{project['id']}/messages"
        wake = await _send(client, url, {**_note(worker, lead, "已更新候选结构"), "wake": True})
        await _status(client, url, wake)
        if new_question:
            latest = await _question(client, lead)
            assert latest != old

    async with workspace(settings, model) as (_, client):
        path = f"/sessions/{lead}/questions/{old}/answer"
        assert await _attention(client, lead) == ([latest] if new_question else [])
        answer = {"answers": [{"id": "sites", "selected": ["top"]}]}
        stale = await client.post(path, json=answer)
        assert stale.status_code == 409, stale.text
        assert "question_superseded" in stale.text
        assert len(prompts) == 2
        if new_question:
            assert (await client.post(path.replace(old, latest), json=answer)).status_code == 202
            await _wait_for_answer(client, lead, latest)
            assert len(prompts) == 3


@pytest.mark.parametrize("follow_up_question", [False, True])
async def test_wakeup_preserves_only_included_user_guidance_for_next_turn_after_restart(
    settings_factory: Callable,
    follow_up_question: bool,
) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    prompts = []
    correction, discarded = "参考态改为气相 CO，编号 G17", "已撤回的编号 G89"

    async def model(request: httpx.Request) -> httpx.Response:
        prompts.append(json.loads(request.content))
        if len(prompts) == 1:
            entered.set()
            await release.wait()
        if len(prompts) == 2 and follow_up_question:
            return reply("", ("ask_user_question", {"questions": [ASK]}))
        # Do not echo the correction into the model's own answer.
        return reply("已核对，下一步检查吸附能")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead, worker = project["lead_id"], await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        note = await _send(client, url, {**_note(worker, lead, "请核实参考态"), "wake": True})
        path = f"/sessions/{lead}/chat-requests"
        try:
            await asyncio.wait_for(entered.wait(), 5)
            run_id = (await client.get(path)).json()["active_run_id"]
            base = f"{path}/{note['request_id']}/guidance"
            active, withdrawn = f"{base}/{uuid4()}", f"{base}/{uuid4()}"
            stale = {"run_id": str(uuid4()), "message": discarded}
            assert (await client.put(active, json=stale)).status_code == 409
            for target, text in ((active, correction), (withdrawn, discarded)):
                result = await client.put(target, json={"run_id": run_id, "message": text})
                assert result.json() == {"status": "pending"}
            assert (await client.delete(withdrawn)).json() == {"status": "withdrawn"}
        finally:
            release.set()
        await _status(client, url, note)
        assert len(prompts) == 2
        assert content(prompts[-1]).count(correction) == 1
        assert discarded not in content(prompts[-1])
        queued = (await client.get(path)).json()["requests"]
        receipt = next(q for q in queued if q["id"] == note["request_id"])
        assert [g["status"] for g in receipt["guidance"]] == ["included", "withdrawn"]

    async with workspace(settings, model) as (_, client):
        again = await client.put(active, json={"run_id": run_id, "message": correction})
        assert again.json() == {"status": "included"}
        if follow_up_question:
            key = await _question(client, lead)
            answer = {"answers": [{"id": "sites", "selected": ["top"]}]}
            resumed = await client.post(f"/sessions/{lead}/questions/{key}/answer", json=answer)
            assert resumed.status_code == 202, resumed.text
            await _wait_for_answer(client, lead, key)
        else:
            next_turn = await client.post("/chat", json={"session_id": lead, "message": "继续核对"})
            assert next_turn.status_code == 200, next_turn.text
        assert len(prompts) == 3
        assert content(prompts[-1]).count(correction) == 1
        assert discarded not in content(prompts[-1])
        history = (await client.get(f"/sessions/{lead}")).json()["messages"]
        assert str(history).count(correction) == 1 and discarded not in str(history)
        assert not any("请核实参考态" in m["content"] for m in history if m["role"] == "user")
