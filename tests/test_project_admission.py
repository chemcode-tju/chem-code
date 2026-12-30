"""Exercise retries at the edge of a transaction before background consumers have run."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, start, wait_for, workspace
from test_project_messages import _worker

from chemistry_agent.core.auth import create_user_account
from chemistry_agent.core.schemas import TokenUsage


async def test_creation_replay_survives_lost_response_and_does_not_resurrect_project(
    settings_factory: Callable,
) -> None:
    settings = settings_factory()
    body = {"name": "Cu(111)", "coordinated": True, "request_id": str(uuid4())}
    url = "/api/projects"
    async with workspace(settings, lambda _: reply("unused")) as (_, client):
        responses = await asyncio.gather(*(client.post(url, json=body) for _ in range(8)))
        assert all(r.status_code == 201 for r in responses), responses[0].text
        original = responses[0].json()
        assert original["lead_id"] and all(r.json() == original for r in responses)
        assert len((await client.get(url)).json()) == 1
        key = f"{url}/{original['id']}"
        edited = await client.put(
            f"{key}/overview",
            json={"revision": 1, "name": "Cu+CO", "memory": "桥位 B"},
        )
        assert edited.status_code == 200
        assert (await client.post(url, json={**body, "name": "other"})).status_code == 409
    async with workspace(settings, lambda _: reply("unused")) as (_, client):
        assert (await client.post(url, json=body)).json() == edited.json()
        deleted = await client.delete(key, params={"revision": 2})
        assert deleted.status_code == 204
        assert (await client.post(url, json=body)).status_code == 409
        assert (await client.get(url)).json() == []
        fresh = (await client.post(url, json={**body, "request_id": str(uuid4())})).json()
        assert fresh["lead_id"] != original["lead_id"]
        assert not fresh["memory"] and not fresh["instructions"]


async def test_creation_key_is_user_scoped_and_optional(settings_factory: Callable) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    accounts = {"first": "local-test-only-project1", "second": "local-test-only-project2"}
    for name, password in accounts.items():
        await create_user_account(settings, name, password)
    body = {"name": "批次 1", "coordinated": True, "request_id": str(uuid4())}
    async with workspace(settings, lambda _: reply("unused")) as (app, _):
        identities = set()
        for name, password in accounts.items():
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
            ) as client:
                await client.post("/auth/login", json={"username": name, "password": password})
                one = await client.post("/api/projects", json=body)
                assert one.status_code == 201, one.text
                two = await client.post("/api/projects", json=body)
                assert two.json() == one.json()
                identities.add(two.json()["lead_id"])
                legacy = await create(client, name=body["name"])
                assert legacy["lead_id"] != one.json()["lead_id"]
                assert len((await client.get("/api/projects")).json()) == 2
        assert len(identities) == 2


async def test_lead_sees_all_prior_reports_before_followup_even_if_consumer_lags(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        other = await create(client)
        store = app.state.store
        for index in range(7):
            worker = await _worker(app.state, project if index < 6 else other, f"构型{index}")
            run, _ = await store.begin_run(worker)
            answer = f"样品 {index} 的结果"
            await store.complete_run(
                worker, run, [{"role": "assistant", "content": answer}], answer, [], TokenUsage()
            )
        lead = project["lead_id"]
        run, history = await store.begin_run(lead)
        assert len(history) == 6
        assert all(f"样品 {i} 的结果" in entry["content"] for i, entry in enumerate(history))
        await store.complete_run(
            lead, run, [{"role": "assistant", "content": "核对过了"}], "核对过了", [], TokenUsage()
        )
        assert not (await client.get(f"/sessions/{other['lead_id']}")).json()["messages"]
        await app.state.project_service.drain()
        assert len((await client.get(f"/sessions/{lead}")).json()["messages"]) == 7
        assert len((await client.get(f"/sessions/{other['lead_id']}")).json()["messages"]) == 1


async def test_queued_delegation_cannot_be_silently_rewritten_by_other_window(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        task = "核实原构型"
        receipt = await start(client, project, task=task)
        key = receipt["request_id"]
        url = f"/sessions/{receipt['id']}/chat-requests/{key}"
        for proposed in ("另一个构型", None):
            changed = await client.patch(url, json={"previous": task, "message": proposed})
            assert changed.status_code == 409
        same = await start(client, project, task=task, request_id=key)
        assert same == receipt
        stopped = await client.post(
            f"/api/projects/{project['id']}/threads/{receipt['id']}/stop",
            json={"request_id": key},
        )
        assert stopped.status_code == 200 and stopped.json()["status"] == "stopped"


async def test_second_completion_cannot_duplicate_trace_or_replace_original_result(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        project = await create(client)
        session = await _worker(app.state, project)
        store = app.state.store
        run, _ = await store.begin_run(session)

        async def finish(text: str) -> None:
            await store.complete_run(
                session, run, [{"role": "assistant", "content": text}], text, [], TokenUsage()
            )

        await asyncio.gather(*(finish("结果 1") for _ in range(5)))
        await finish("过期结果")
        await app.state.project_service.drain()
        assert content(await store.get_session(session)) == "结果 1"
        saved = await store.get_run(run)
        assert saved["answer"] == "结果 1"
        assert content(await store.get_session(project["lead_id"])).count("结果 1") == 1


@pytest.mark.parametrize("invalid", ["invalid", "{}", "null", "wrong_thread"])
async def test_one_unreadable_receipt_does_not_block_rest_of_project_on_startup(
    settings_factory: Callable,
    invalid: str,
) -> None:
    settings = settings_factory()
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content)["messages"][-1]["content"])
        return reply("新数据已读")

    async with workspace(settings, model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        first = await start(client, project, task="旧任务")
        second = await start(client, project, task="新任务")
        if invalid == "wrong_thread":
            invalid = json.dumps({"session_id": second["id"], "message": "其他任务"})
        async with app.state.store.transaction():
            await app.state.store.db.execute(
                "UPDATE chat_requests SET body=? WHERE id=?", (invalid, first["request_id"])
            )
    async with workspace(settings, model) as (_, client):
        await wait_for(client, f"/sessions/{second['id']}", lambda d: "新数据已读" in content(d))
        page = await client.get(f"/sessions/{first['id']}/chat-requests")
        assert page.status_code == 200 and page.json()["requests"][0]["status"] == "failed"
        assert not page.json()["requests"][0]["retryable"]
        latest = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        thread = next(row for row in latest["threads"] if row["id"] == first["id"])
        assert thread["status"] == "failed" and thread["task"] == ""
        assert seen == ["新任务"]
        edited = await client.patch(
            f"/sessions/{first['id']}/chat-requests/{first['request_id']}",
            json={"previous": "旧任务", "message": "覆盖"},
        )
        assert edited.status_code == 409


@pytest.mark.parametrize(
    ("phase", "payload"),
    [("model", "{"), ("model", "null"), ("legacy", "{}"), ("tools", "{}")],
)
async def test_unreadable_checkpoint_is_not_replayed_or_allowed_to_block_the_same_thread(
    settings_factory: Callable, phase: str, payload: str
) -> None:
    settings = settings_factory()
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content)["messages"][-1]["content"])
        return reply("已读取后续任务")

    async with workspace(settings, model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        first = await start(client, project, task="执行结果未知的旧任务")
        second = await start(client, project, task="新任务", thread_id=first["id"])
        async with app.state.store.transaction():
            await app.state.store.db.execute(
                "UPDATE chat_checkpoints SET phase=?,payload=? WHERE request_id=?",
                (phase, payload, first["request_id"]),
            )
    async with workspace(settings, model) as (app, client):
        url = f"/sessions/{first['id']}"
        await wait_for(client, url, lambda d: "已读取后续任务" in content(d))
        page = await client.get(f"{url}/chat-requests")
        rows = {item["id"]: item for item in page.json()["requests"]}
        assert rows[first["request_id"]]["status"] == "uncertain"
        assert rows[second["request_id"]]["status"] == "completed"
        assert seen == ["新任务"]
        edited = await client.patch(
            f"{url}/chat-requests/{first['request_id']}", json={"previous": "旧任务"}
        )
        assert edited.status_code == 409
        async with app.state.store.lock:
            saved = await app.state.store._one(
                "SELECT payload FROM chat_checkpoints WHERE request_id=?", (first["request_id"],)
            )
            assert saved["payload"] == payload
    async with workspace(settings, model) as (_, client):
        assert (await client.get(f"{url}/chat-requests")).status_code == 200
        assert seen == ["新任务"]
