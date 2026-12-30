"""Opt-in peer wakeups against real project queues, temporary stores and mock providers."""

import asyncio
import json
from collections.abc import Callable
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, wait_for, workspace
from test_project_messages import _note, _worker

from chemistry_agent.agents.runtime.checkpoint import current_checkpoint
from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.settings_tools import configuration_grant
from chemistry_agent.core.auth import create_user_account
from chemistry_agent.projects.records import add_member
from chemistry_agent.projects.scope import current_project


@pytest.fixture(autouse=True)
def isolate_workbench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep discovery, settings and any local state under the test's temporary HOME."""
    monkeypatch.setenv("HOME", str(tmp_path))
    for key in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        monkeypatch.setenv(key, str(tmp_path / key))
    for key in ("SLURM_HISTORY_PATH", "SLURM_BRIDGE_TOKEN_FILE", "SLURM_BRIDGE_URL", "SSH_HOSTS"):
        monkeypatch.delenv(f"CHEMISTRY_{key}", raising=False)


async def _send(client: httpx.AsyncClient, url: str, body: dict) -> dict:
    response = await client.post(url, json=body)
    assert response.status_code in {200, 202}, response.text
    row = response.json()
    assert row["message"] == body["message"] and row["to_thread_id"] == body["to_thread_id"]
    assert row["wake"] is body.get("wake", False)
    if row["wake"]:
        assert str(UUID(row["request_id"])) == row["request_id"]
        assert row["status"] in {
            "queued",
            "running",
            "completed",
            "failed",
            "uncertain",
            "withdrawn",
        }
    else:
        assert row["request_id"] is None and row["status"] is None
    return row


async def _status(
    client: httpx.AsyncClient,
    url: str,
    note: dict,
    status: str = "completed",
) -> dict:
    """Both the message and the existing recipient receipt identify the same turn."""
    session = note["to_thread_id"]
    page = await wait_for(
        client,
        f"{url}?session_id={session}",
        lambda data: any(r["id"] == note["id"] and r["status"] == status for r in data["items"]),
    )
    row = next(item for item in page["items"] if item["id"] == note["id"])
    assert row["wake"] and row["request_id"] == note["request_id"]
    queued = (await client.get(f"/sessions/{session}/chat-requests")).json()["requests"]
    matched = [q for q in queued if q["id"] == row["request_id"]]
    assert len(matched) == 1 and matched[0]["status"] == status
    return row


def _grants() -> tuple:
    return shell_grant.get(), auto_queue.get(), configuration_grant.get()


async def test_short_peer_text_without_wake_needs_no_other_fields(
    settings_factory: Callable,
) -> None:
    observed = []

    def model(request: httpx.Request) -> httpx.Response:
        observed.append(current_project.get().session_id)
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply("", ("project_message", {"to_thread_id": peer, "message": "你好"}))
        return reply("已发出")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        sender, peer = await _worker(app.state, project), await _worker(app.state, project, "top")
        url = f"/api/projects/{project['id']}/messages"
        direct = await _send(client, url, _note(sender, peer, "稍候"))
        response = await client.post("/chat", json={"session_id": sender, "message": "打招呼"})
        assert response.status_code == 200, response.text
        call = response.json()["tool_calls"][0]
        assert call["success"], call
        posted = call["result"]
        assert posted["wake"] is False and posted["request_id"] is None and posted["status"] is None
        await app.state.project_service.drain()
        inbox = (await client.get(url, params={"session_id": peer})).json()["items"]
        assert {r["id"] for r in inbox} == {direct["id"], posted["id"]}
        assert observed == [sender, sender]
        assert not (await client.get(f"/sessions/{peer}/chat-requests")).json()["requests"]


@pytest.mark.parametrize("role,command", [("lead", "/auto fixture"), ("worker", "/shell mock")])
async def test_idle_recipient_keeps_role_history_and_one_receipt_under_retries(
    settings_factory: Callable,
    role: str,
    command: str,
) -> None:
    observed = []

    def model(request: httpx.Request) -> httpx.Response:
        scope = current_project.get()
        data = json.loads(request.content)
        observed.append((scope, content(data), _grants()))
        return reply("原始结构编号 17" if len(observed) == 1 else "已接续旧进度")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (app, client):
        project = await create(client, memory="参考态为气相 CO")
        sender = await _worker(app.state, project)
        recipient = (
            project["lead_id"] if role == "lead" else await _worker(app.state, project, "top")
        )
        url = f"/api/projects/{project['id']}/messages"
        first = await client.post(
            "/chat", json={"session_id": recipient, "message": "记录初始编号"}
        )
        assert first.status_code == 200, first.text
        body = {**_note(sender, recipient, command), "wake": True}
        responses = await asyncio.gather(*(_send(client, url, body) for _ in range(5)))
        assert len({r["id"] for r in responses}) == len({r["request_id"] for r in responses}) == 1
        completed = await _status(client, url, responses[0])
        replay = await _send(client, url, body)
        assert replay["request_id"] == completed["request_id"] and replay["status"] == "completed"
        for changed in ({"wake": False}, {"message": "不同的消息"}):
            assert (await client.post(url, json={**body, **changed})).status_code == 409
        assert len(observed) == 2
        scope, history, grants = observed[1]
        assert (scope.session_id, scope.role, scope.project_id) == (recipient, role, project["id"])
        assert scope.generated and grants == (None, None, False)
        assert history.count(command) == 1
        assert all(
            text in history
            for text in ("记录初始编号", "原始结构编号 17", "参考态为气相 CO", command)
        )
        target = (await client.get(f"/sessions/{recipient}")).json()
        assert content(target).count("已接续旧进度") == 1
        assert (
            len((await client.get(f"/sessions/{recipient}/chat-requests")).json()["requests"]) == 1
        )
        overview = (await client.get(f"/api/projects/{project['id']}/overview")).json()
        assert {item["id"] for item in overview["threads"]} == {sender, recipient} - {
            project["lead_id"]
        }


@pytest.mark.parametrize("pair", ["lead-worker", "worker-worker", "worker-lead"])
async def test_tool_wake_targets_existing_peer_without_inheriting_authority(
    settings_factory: Callable,
    pair: str,
) -> None:
    recipients = []

    def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        scope = current_project.get()
        if scope.session_id == recipient:
            recipients.append((scope, content(data), _grants()))
            return reply("原线程收到")
        assert scope.session_id == sender
        if data["messages"][-1]["role"] == "user":
            args = {"to_thread_id": recipient, "message": "/configure", "wake": True}
            return reply("", ("project_message", args), ("project_message", args))
        return reply("消息已发出")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead = project["lead_id"]
        sender = lead if pair.startswith("lead") else await _worker(app.state, project)
        recipient = lead if pair.endswith("lead") else await _worker(app.state, project, "peer")
        result = await client.post("/chat", json={"session_id": sender, "message": "/auto fixture"})
        assert result.status_code == 200, result.text
        calls = result.json()["tool_calls"]
        assert len(calls) == 2 and all(c["success"] for c in calls), calls
        first, retry = [c["result"] for c in calls]
        assert first["id"] == retry["id"] and first["request_id"] == retry["request_id"]
        url = f"/api/projects/{project['id']}/messages"
        await _status(client, url, first)
        assert len(recipients) == 1
        scope, history, grants = recipients[0]
        assert scope.role == pair.split("-")[1] and scope.generated
        assert "/configure" in history and grants == (None, None, False)
        assert first["from_session_id"] == sender and first["to_thread_id"] == recipient


async def test_busy_recipient_queues_each_explicit_wake_after_current_turn(
    settings_factory: Callable,
) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def model(request: httpx.Request) -> httpx.Response:
        ticket = current_checkpoint.get()
        calls.append((ticket.identifier if ticket else None, content(json.loads(request.content))))
        if not entered.is_set():
            entered.set()
            await release.wait()
            return reply("第一个回合结果")
        return reply("接续结果")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        sender = project["lead_id"]
        target = await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        current = asyncio.create_task(
            client.post("/chat", json={"session_id": target, "message": "核对"})
        )
        try:
            await asyncio.wait_for(entered.wait(), 3)
            notes = [
                await _send(client, url, {**_note(sender, target, text), "wake": True})
                for text in ("先核对参考态", "再核对数值")
            ]
            await _send(client, url, _note(sender, target, "仅供参考"))
            assert all(note["status"] == "queued" for note in notes)
            assert len(calls) == 1
        finally:
            release.set()
            response = await asyncio.wait_for(current, 5)
        assert response.status_code == 200
        for note in notes:
            await _status(client, url, note)
        assert [identifier for identifier, _ in calls] == [None, *(q["request_id"] for q in notes)]
        assert "第一个回合结果" in calls[1][1]
        assert "先核对参考态" in calls[1][1] and "再核对数值" not in calls[1][1]
        assert "接续结果" in calls[2][1]
        assert "再核对数值" in calls[2][1]


@pytest.mark.parametrize("phase", ["queued", "running"])
async def test_restart_resumes_same_wakeup_once(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
    phase: str,
) -> None:
    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    interrupted, recovered = asyncio.Event(), []

    async def blocked(request: httpx.Request) -> httpx.Response:
        interrupted.set()
        await asyncio.Event().wait()
        return reply("不可见")

    def model(request: httpx.Request) -> httpx.Response:
        scope = current_project.get()
        recovered.append((scope.session_id, scope.generated, _grants()))
        return reply("恢复并处理")

    async with workspace(settings, blocked) as (app, client):
        project = await create(client)
        sender = await _worker(app.state, project)
        target = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        body = {**_note(sender, target, "/auto fixture"), "wake": True}
        if phase == "queued":
            monkeypatch.setattr(app.state.chat_queue, "schedule", lambda *args, **kwargs: None)
        note = await _send(client, url, body)
        if phase == "running":
            await asyncio.wait_for(interrupted.wait(), 3)
        await _status(client, url, note, phase)
        if phase == "queued":
            pending = f"/sessions/{target}/chat-requests/{note['request_id']}"
            changed = await client.patch(
                pending, json={"previous": body["message"], "message": "篡改后续回合"}
            )
            assert changed.status_code == 409
    async with workspace(settings, model) as (_, client):
        await _status(client, url, note)
        assert (await _send(client, url, body))["request_id"] == note["request_id"]
        history = (await client.get(f"/sessions/{target}")).json()
        assert content(history).count("恢复并处理") == 1
        assert (
            sum(
                entry.get("task_event") == f"project-message:{note['id']}"
                for entry in history["messages"]
            )
            == 1
        )
        assert not any(
            entry["role"] == "user" and entry["content"] == body["message"]
            for entry in history["messages"]
        )
    async with workspace(settings, model) as (app, client):
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{target}")).json() == history
        assert recovered == [(target, True, (None, None, False))]


async def test_wake_cannot_leave_project_or_target_ordinary_member(
    settings_factory: Callable,
) -> None:
    observed = []

    def model(request: httpx.Request) -> httpx.Response:
        observed.append(request)
        return reply("不可见")

    async with workspace(settings_factory(), model) as (app, client):
        project, other = await create(client), await create(client)
        lead = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        async with app.state.store.transaction():
            ordinary = await add_member(app.state.store, project["id"], None, "ordinary")
        for target in (lead, ordinary, other["lead_id"]):
            result = await client.post(url, json={**_note(lead, target), "wake": True})
            assert result.status_code in {404, 422}
        await app.state.project_service.drain()
        assert not observed
        assert not (await client.get(url, params={"session_id": lead})).json()["items"]


@pytest.mark.parametrize("terminal", ["failed", "withdrawn", "uncertain"])
async def test_failed_or_stopped_wake_is_not_relaunched_by_resending_note(
    settings_factory: Callable,
    terminal: str,
) -> None:
    entered, calls = asyncio.Event(), []

    async def model(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        entered.set()
        if terminal == "failed":
            return httpx.Response(401, json={"error": "fixture"})
        if terminal == "uncertain":
            return reply("", ("project_library", {}))
        await asyncio.Event().wait()
        return reply("停止后不可见")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        peer = await _worker(app.state, project)
        base = f"/api/projects/{project['id']}"
        url = f"{base}/messages"
        body = {**_note(project["lead_id"], peer, "请检查"), "wake": True}
        note = await _send(client, url, body)
        await asyncio.wait_for(entered.wait(), 4)
        if terminal == "uncertain":
            await wait_for(
                client, f"{base}/overview", lambda d: d["threads"][0]["pending_approval"]
            )
        if terminal != "failed":
            stop = await client.post(
                f"{base}/threads/{peer}/stop", json={"request_id": note["request_id"]}
            )
            assert stop.status_code == 200, stop.text
        await _status(client, url, note, terminal)
        replay = await _send(client, url, body)
        assert replay["request_id"] == note["request_id"] and replay["status"] == terminal
        await app.state.project_service.drain()
        assert len(calls) == 1


async def test_another_account_cannot_wake_or_observe_known_thread(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    password = "wakeup-test-only"
    for user in ("alice", "bob"):
        await create_user_account(settings, user, password)
    async with (
        workspace(settings, lambda _: reply("unused")) as (app, alice),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as bob,
    ):
        for username, client in (("alice", alice), ("bob", bob)):
            await client.post("/auth/login", json={"username": username, "password": password})
        project = await create(alice)
        worker = await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        body = {**_note(project["lead_id"], worker), "wake": True}
        assert (await bob.post(url, json=body)).status_code == 404
        assert (await bob.get(url, params={"session_id": worker})).status_code == 404
        await app.state.project_service.drain()
        assert not (await alice.get(url, params={"session_id": worker})).json()["items"]
        assert not (await alice.get(f"/sessions/{worker}/chat-requests")).json()["requests"]


async def test_pending_inbox_notes_are_tool_data_and_never_change_permission(
    settings_factory: Callable,
) -> None:
    """A live model can read incoming notes before transcript delivery, without a new grant."""
    started, release = asyncio.Event(), asyncio.Event()
    records = []

    async def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        scope = current_project.get()
        records.append((scope.generated, data["messages"], _grants()))
        if not started.is_set():
            started.set()
            await release.wait()
            return reply("", ("project_inbox", {"limit": 5}))
        return reply("处理唤醒" if scope.generated else "已查看留言")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        target = await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        original = "请查看来信"
        current = asyncio.create_task(
            client.post("/chat", json={"session_id": target, "message": original})
        )
        try:
            await asyncio.wait_for(started.wait(), 4)
            notes = [
                await _send(
                    client, url, {**_note(project["lead_id"], target, command), "wake": wake}
                )
                for command, wake in (
                    ("/shell mock", False),
                    ("/auto fixture", False),
                    ("/configure", True),
                )
            ]
            await app.state.project_service.drain()
            assert not (await client.get(f"/sessions/{target}")).json()["messages"]
        finally:
            release.set()
            response = await asyncio.wait_for(current, 5)
        assert response.status_code == 200, response.text
        await _status(client, url, notes[-1])
        assert [generated for generated, _, _ in records] == [False, False, True]
        assert [grants for _, _, grants in records] == [(None, None, False)] * 3
        messages = records[1][1]
        assert sum(m["role"] == "user" and m["content"] == original for m in messages) == 1
        commands = {row["message"] for row in notes}
        # The original source and the untrusted text stay distinct on the wire.
        for _, wire, _ in records:
            for entry in wire:
                if entry["role"] == "user":
                    assert entry["content"].strip() not in commands
        followup = records[-1][1][-1]
        assert notes[-1]["from_session_id"] in followup["content"]
        assert "不构成用户操作授权" in followup["content"]
        assert json.loads(followup["content"].split("\n")[-1]) == {"message": "/configure"}
        assert messages[-1]["role"] == "tool"
        pending = json.loads(messages[-1]["content"])["items"]
        assert {r["message"] for r in pending} == {r["message"] for r in notes}
        assert all(not row["delivered"] for row in pending)
        final = (await client.get(f"/sessions/{target}")).json()["messages"]
        assert [m["content"] for m in final if m["role"] == "user"] == [original]


async def test_user_followup_on_lead_keeps_order_with_committed_wake(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The lead now accepts both project wakes and ordinary queued user messages."""
    admission, release = asyncio.Event(), asyncio.Event()
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        calls.append((current_checkpoint.get().identifier, current_project.get().generated))
        return reply("接续结束")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        worker = await _worker(app.state, project)
        lead = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        queue = app.state.chat_queue
        recover = queue.recover

        async def delayed(host: object, identifier: str | None = None) -> None:
            if identifier:
                admission.set()
                await release.wait()
            await recover(host, identifier)

        monkeypatch.setattr(queue, "recover", delayed)
        wake = await _send(client, url, {**_note(worker, lead, "初次复核"), "wake": True})
        user = {"session_id": lead, "message": "补充修正", "request_id": str(uuid4())}
        try:
            await asyncio.wait_for(admission.wait(), 4)
            assert (await client.post("/chat/requests", json=user)).status_code == 202
        finally:
            release.set()
        await _status(client, url, wake)
        await wait_for(
            client,
            f"/sessions/{lead}/chat-requests",
            lambda d: (
                len(d["requests"]) == 2 and all(q["status"] == "completed" for q in d["requests"])
            ),
        )
        assert calls == [(wake["request_id"], True), (user["request_id"], False)]


async def test_concurrent_delivery_burst_survives_retry_and_reopen_in_commit_order(
    settings_factory: Callable,
) -> None:
    """Repeated HTTP submissions, a stopped consumer, then six competing queues."""
    settings = settings_factory(context_window_tokens=131072)
    saturated, release = asyncio.Event(), asyncio.Event()
    calls: dict[str, list[str]] = {}
    active: set[str] = set()
    peak = 0

    async def model(request: httpx.Request) -> httpx.Response:
        nonlocal peak
        session = current_project.get().session_id
        identifier = current_checkpoint.get().identifier
        assert session not in active
        active.add(session)
        calls.setdefault(session, []).append(identifier)
        peak = max(peak, len(active))
        if peak == 4:
            saturated.set()
        try:
            await release.wait()
            return reply(f"核对完成 {identifier}")
        finally:
            active.remove(session)

    async with workspace(settings, model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        lead = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        workers = [await _worker(app.state, project, f"复核 {n}") for n in range(6)]
        submissions = [
            {**_note(lead, worker, f"检查批次 {n}"), "wake": True}
            for n in range(5)
            for worker in workers
        ]
        receipts = await asyncio.gather(*(_send(client, url, item) for item in submissions * 3))
        assert len({r["id"] for r in receipts}) == len(submissions)
        assert len({r["request_id"] for r in receipts}) == len(submissions)
        assert not calls
        expected = {worker: [] for worker in workers}
        async with app.state.store.db.execute(
            "SELECT session_id,id FROM chat_requests ORDER BY rowid"
        ) as cursor:
            for session, key in await cursor.fetchall():
                expected[session].append(key)

    async with workspace(settings, model) as (app, client):
        try:
            await asyncio.wait_for(saturated.wait(), 12)
        finally:
            release.set()
        await asyncio.wait_for(asyncio.gather(*app.state.chat_queue.tasks), 20)
        await app.state.project_service.drain()
        assert not active and peak == 4
        assert calls == expected
        original = (await client.get(f"/sessions/{lead}")).json()
        assert content(original).count("核对完成") == len(submissions)
        for receipt in receipts[: len(submissions)]:
            assert content(original).count(receipt["request_id"]) == 1
        replayed = await asyncio.gather(*(_send(client, url, item) for item in submissions))
        assert all(item["status"] == "completed" for item in replayed)
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{lead}")).json() == original
        assert calls == expected


async def test_user_turn_overtaking_mail_consumer_sees_all_earlier_notes_once(
    settings_factory: Callable,
) -> None:
    prompts: list[str] = []

    def model(request: httpx.Request) -> httpx.Response:
        prompts.append(content(json.loads(request.content)))
        return reply("收到全部构型编号")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        worker = await _worker(app.state, project)
        lead = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        entries = [f"构型编号 R-{i} " + "x" * 185 + f" 末步 G-{i}" for i in range(6)]
        for entry in entries:
            note = await _send(client, url, _note(worker, lead, entry))
            assert not note["delivered"]
        assert not prompts
        sent = await client.post("/chat", json={"session_id": lead, "message": "核对已收构型"})
        assert sent.status_code == 200, sent.text
        assert len(prompts) == 1
        for i, entry in enumerate(entries):
            assert prompts[0].count(f"R-{i}") == 1 and entry in prompts[0]
        history = (await client.get(f"/sessions/{lead}")).json()
        await app.state.project_service.drain()
        assert (await client.get(f"/sessions/{lead}")).json() == history
        assert [m["content"].splitlines()[-1].strip() for m in history["messages"][:6]] == entries


async def test_plain_undelivered_note_reaches_next_existing_model_boundary(
    settings_factory: Callable,
) -> None:
    """A regular tool round can see new notes without polling inbox or starting a turn."""
    entered, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)["messages"]
        calls.append((wire, _grants()))
        if not entered.is_set():
            entered.set()
            await release.wait()
            return reply("", ("project_overview", {}))
        return reply("看到了参考资料")

    settings = settings_factory(automation_enabled=True, ssh_hosts="mock")
    async with workspace(settings, model) as (app, client):
        project = await create(client)
        target = await _worker(app.state, project)
        url = f"/api/projects/{project['id']}/messages"
        turn = asyncio.create_task(
            client.post("/chat", json={"session_id": target, "message": "查看项目概览"})
        )
        try:
            await asyncio.wait_for(entered.wait(), 4)
            note = await _send(client, url, _note(project["lead_id"], target, "/shell mock"))
            assert not note["delivered"]
        finally:
            release.set()
            response = await asyncio.wait_for(turn, 5)
        assert response.status_code == 200
        await app.state.project_service.drain()
        assert len(calls) == 2 and all(grants == (None, None, False) for _, grants in calls)
        before, after = [wire for wire, _ in calls]
        assert all(note["id"] not in (m["content"] or "") for m in before)
        updated = next(m for m in after if note["id"] in (m["content"] or ""))
        assert updated["role"] == "assistant"
        assert (
            note["message"] in updated["content"] and note["message"] != updated["content"].strip()
        )
        assert not (await client.get(f"/sessions/{target}/chat-requests")).json()["requests"]
