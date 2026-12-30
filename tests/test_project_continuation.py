"""Simulated scheduler receipts, a real queue and temporary stores only."""

import asyncio
import json
import time
from collections.abc import Callable
from typing import Any
from uuid import uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, wait_for, workspace
from test_project_messages import _worker
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.model_runtime import ModelScope, current_model_scope
from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.settings_tools import configuration_grant
from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import TokenUsage, ToolExecution
from chemistry_agent.monitoring import continuation_index
from chemistry_agent.monitoring.job_events import record_events
from chemistry_agent.monitoring.wait_ledger import WaitLedger
from chemistry_agent.monitoring.wait_models import WaitCondition, WaitRegister
from chemistry_agent.projects.continuation import reconcile
from chemistry_agent.projects.messages import Message, _send
from chemistry_agent.projects.scope import current_project


async def enable(state: Any, project: dict, instruction: str = "") -> None:
    # Drive the coordinator explicitly rather than racing its periodic scan.
    if getattr(state, "continuation", None):
        await state.continuation.close()
    async with state.store.transaction():
        await state.store.db.execute(
            "INSERT OR REPLACE INTO continuation_policies "
            "(project_id,lead_id,enabled,paused_until,on_failure,"
            "instruction,revision,updated,since) "
            "VALUES(?,?,1,0,1,?,1,?,0)",
            (project["id"], project["lead_id"], instruction, time.time()),
        )


def outcome(project: dict, job: str, session: str = "", **values: Any) -> dict:
    return {
        "key": str(uuid4()),
        "project_id": project["id"],
        "session_id": session or project["lead_id"],
        "source": "plan" if session else "follow",
        "plan_id": str(uuid4()) if session else "",
        "generic_job_id": str(uuid4()) if session else "",
        "node_id": f"node_{job}" if session else "",
        "host": "nd2",
        "alias": "nd2",
        "user": "alice",
        "submitted": "2026-12-27T08:36:20",
        "name": "test",
        "session_title": "临时线程",
        "identity": {},
        "job_id": job,
        "state": "COMPLETED",
        "success": True,
        "title": "未受信任的作业名",
        "detail": "未受信任的输出",
        **values,
    }


def plan_for(*items: dict) -> dict:
    plan = {
        "id": items[0]["plan_id"],
        "status": "completed",
        "goal": "模拟运行",
        "nodes": [{"kind": "job", "id": item["node_id"]} for item in items],
        "runtime": {
            item["node_id"]: {
                "generic_job_id": item["generic_job_id"],
                "status": "completed" if item["success"] else "failed",
                "job": {"scheduler_job_id": item["job_id"]},
            }
            for item in items
        },
    }
    record_events(plan)
    return plan


async def scan(state: Any, project: dict, *items: dict, **kwargs: Any) -> list[dict]:
    async with state.store.transaction():
        for item in items:
            await continuation_index.register(state.store, item)
            await continuation_index.transition(
                state.store,
                {**item, "status": "watching", "detail": ""},
                "observed",
                success=item["success"],
            )
    results = await reconcile(state, project["id"], project["lead_id"], list(items), **kwargs)
    return [results[item["key"]] for item in items]


async def finish(store: Any, session: str, run: str, **kwargs: Any) -> None:
    await store.complete_run(
        session,
        run,
        [{"role": "assistant", "content": "原回复"}],
        "原回复",
        kwargs.get("tools", []),
        TokenUsage(),
    )


async def test_follow_batch_once_across_shutdown_with_no_new_grants(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(automation_enabled=True)
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        if "tools" in (data := json.loads(request.content)):
            calls.append(
                (
                    current_project.get(),
                    auto_queue.get(),
                    shell_grant.get(),
                    configuration_grant.get(),
                    content(data),
                )
            )
        return reply("已核对两项")

    async with workspace(settings, model) as (app, client):
        state = app.state
        await state.project_service.close()
        project = await create(client)
        lead = project["lead_id"]
        await enable(state, project, "/auto gpu\n核对已有记录")
        a = outcome(project, "98_3")
        b = outcome(project, "99", host="nd3", success=False, state="TIMEOUT")
        batches = await asyncio.gather(
            *(scan(state, project, *items) for items in ((a, b), (b, a), (b,), (a,)))
        )
        receipts = [r for batch in batches for r in batch]
        assert {r["status"] for r in receipts} == {"queued"}
        request_ids = {r["request_id"] for r in receipts}
        assert len(request_ids) == 1 and not calls
        async with state.store.lock:
            assert (await state.store._one("SELECT count(*) FROM chat_requests"))[0] == 1
            assert (await state.store._one("SELECT count(*) FROM project_dispatches"))[0] == 1
    async with workspace(settings, model) as (app, client):
        page = await wait_for(client, f"/sessions/{lead}", lambda d: "已核对两项" in content(d))
        assert [m["role"] for m in page["messages"]] == ["assistant", "assistant"]
        assert page["messages"][0]["task_event"] == "continuation:" + next(iter(request_ids))
        assert all(title in content(page) for title in ("nd2 #98_3", "nd3 #99", "TIMEOUT"))
        assert len(calls) == 1
        scope, queue, shell, configure, prompt = calls[0]
        assert scope.generated and scope.local and scope.session_id == lead
        assert not any([queue, shell, configure])
        assert "/auto gpu" in prompt and "未受信任" not in prompt
        replayed = await scan(app.state, project, b, a)
        assert {r["status"] for r in replayed} == {"delivered"}
        assert {r["request_id"] for r in replayed} == request_ids


async def test_default_lead_reused_and_bundled_workers_fan_into_one_turn(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state = app.state
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        lead = project["lead_id"]
        worker = await _worker(state, project)
        direct = outcome(project, "10", lead)
        a = outcome(project, "11", worker)
        b = outcome(project, "12", worker, plan_id=a["plan_id"], state="FAILED", success=False)
        store = state.store
        ledger = WaitLedger(store)
        for session, plan in ((lead, plan_for(direct)), (worker, plan_for(a, b))):
            await ledger.observe(session, plan)
            pending = await ledger.pending(session, plan)
            run, _ = await store.begin_run(session, event_id=pending["id"])
            assert (await scan(state, project, direct if session == lead else b))[0][
                "status"
            ] == "running"
            await finish(store, session, run)
        result = await scan(state, project, direct, a, b, on_failure=False)
        assert [r["status"] for r in result] == ["delivered", "queued", "skipped"]
        assert not result[0]["request_id"]
        assert (await scan(state, project, a))[0] == result[1]
        async with store.lock:
            row = await store._one("SELECT session_id,body FROM chat_requests")
            assert row["session_id"] == lead and worker in row["body"]
            assert (await store._one("SELECT count(*) FROM chat_requests"))[0] == 1


async def test_explicit_worker_wake_uses_its_existing_receipt(settings_factory: Callable) -> None:
    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state = app.state
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        worker = await _worker(state, project)
        lead = project["lead_id"]
        item = outcome(project, "23", worker)
        plan = plan_for(item)
        ledger = WaitLedger(state.store)
        await ledger.observe(worker, plan)
        event = await ledger.pending(worker, plan)
        run, _ = await state.store.begin_run(worker, event_id=event["id"])
        token = current_model_scope.set(ModelScope(None))
        try:
            note = await _send(
                state,
                project["id"],
                None,
                worker,
                str(uuid4()),
                Message(to_thread_id=lead, message="请接手", wake=True),
                turn=event["id"],
                local=True,
            )
        finally:
            current_model_scope.reset(token)
        await finish(state.store, worker, run)
        result = (await scan(state, project, item))[0]
        assert result["request_id"] == note["request_id"] and result["status"] == "queued"
        async with state.store.lock:
            assert (await state.store._one("SELECT count(*) FROM chat_requests"))[0] == 1


async def test_wait_group_and_changed_attempt_do_not_race_a_worker(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state = app.state
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        worker = await _worker(state, project)
        a = outcome(project, "101", worker)
        b = outcome(project, "102", worker, plan_id=a["plan_id"])
        plan = plan_for(a, b)
        plan["runtime"][b["node_id"]]["status"] = "running"
        ledger = WaitLedger(state.store)
        wait = WaitRegister(
            plan_id=a["plan_id"],
            key="wait-for-pair",
            condition=WaitCondition(
                op="all",
                conditions=[
                    WaitCondition(op="state", node=item["node_id"], states=["completed"])
                    for item in (a, b)
                ],
            ),
            instruction="一起核对",
        )
        await ledger.register(worker, plan, wait)
        await ledger.observe(worker, plan)
        assert (await scan(state, project, a))[0]["status"] == "observed"
        assert not await ledger.pending(worker, plan)
        plan["runtime"][b["node_id"]]["status"] = "completed"
        await ledger.observe(worker, plan)
        event = await ledger.pending(worker, plan)
        run, _ = await state.store.begin_run(worker, event_id=event["id"])
        await finish(state.store, worker, run)
        different = {**a, "key": str(uuid4()), "generic_job_id": str(uuid4())}
        assert (await scan(state, project, different))[0]["status"] == "skipped"
        one, two = await scan(state, project, a, b)
        assert one == two and one["status"] == "queued"


async def test_membership_pause_revision_approval_question_and_busy(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state, store = app.state, app.state.store
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        lead = project["lead_id"]
        item = outcome(project, "101")
        ordinary = (await client.post("/sessions", json={})).json()["id"]
        await client.put(f"/api/projects/sessions/{ordinary}", json={"project_id": project["id"]})
        other = await create(client, name="another")
        bad = [
            outcome(project, "102", ordinary),
            outcome(project, "103", other["lead_id"]),
            outcome(project, "104", state="PENDING"),
            outcome(project, "105", success=False, state="FAILED"),
        ]
        assert {r["status"] for r in await scan(state, project, *bad, on_failure=False)} == {
            "skipped"
        }
        assert (await scan(state, project, item, policy_revision=2))[0]["status"] == "blocked"
        async with store.transaction():
            await store.db.execute(
                "UPDATE continuation_policies SET paused_until=?", (time.time() + 60,)
            )
        assert (await scan(state, project, item))[0]["status"] == "blocked"
        async with store.transaction():
            await store.db.execute("UPDATE continuation_policies SET paused_until=0")
            await store.db.execute(
                "INSERT INTO agent_approvals VALUES('pending',?,'test','{}','pending')", (lead,)
            )
        assert (await scan(state, project, item))[0]["status"] == "blocked"
        async with store.transaction():
            await store.db.execute("UPDATE agent_approvals SET state='expired'")
        run, _ = await store.begin_run(lead)
        assert (await scan(state, project, item))[0]["status"] == "observed"
        await finish(
            store,
            lead,
            run,
            tools=[
                ToolExecution(
                    call_id="ask",
                    name="ask_user_question",
                    arguments={},
                    result={"status": "awaiting_user", "question_id": "user-choice"},
                    success=True,
                )
            ],
        )
        assert (await scan(state, project, item))[0]["status"] == "blocked"
        assert not (await state.chat_queue.list(lead, None))["requests"]
        next_run, _ = await store.begin_run(lead)
        await finish(store, lead, next_run)
        receipt = (await scan(state, project, item))[0]
        assert receipt["status"] == "queued"
        await state.chat_queue.fail(receipt["request_id"], "模拟交接失败")
        after = (await scan(state, project, item))[0]
        assert after["status"] == "failed" and after["request_id"] == receipt["request_id"]
        assert len((await state.chat_queue.list(lead, None))["requests"]) == 1


async def test_lead_task_agent_waits_for_its_own_turn_and_queues_one_relay(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state, store = app.state, app.state.store
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        lead = project["lead_id"]
        task = (await store.create_session("task"))["id"]
        item = outcome(project, "789", lead, state="TIMEOUT", success=False)
        plan = plan_for(item)
        plan["nodes"][0]["parent_task"] = "research"
        plan["job_events"].clear()
        plan["task_agents"] = {"research": {}}
        record_events(plan)
        async with store.transaction():
            await store.db.execute(
                "INSERT INTO task_agent_sessions(session_id,parent_id,plan_id,node_id) "
                "VALUES (?,?,?,?)",
                (task, lead, item["plan_id"], "research"),
            )
        ledger = WaitLedger(store)
        await ledger.observe(lead, plan)
        event = await ledger.pending(lead, plan)
        run, _ = await store.begin_run(task, event_id=event["id"], event_session_id=lead)
        assert (await scan(state, project, item))[0]["status"] == "running"
        async with store.transaction():
            await store.db.execute(
                "INSERT INTO agent_approvals VALUES('pending',?,?,'{}','pending')", (task, run)
            )
        assert (await scan(state, project, item))[0]["status"] == "blocked"
        async with store.transaction():
            await store.db.execute("UPDATE agent_approvals SET state='approved'")
        await finish(store, task, run)
        request = (await scan(state, project, item))[0]
        assert request["status"] == "queued" and request["request_id"]
        assert len((await state.chat_queue.list(lead, None))["requests"]) == 1
        assert not (await state.chat_queue.list(task, None))["requests"]


async def test_provider_change_after_enqueue_fails_closed_without_duplicate(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(automation_enabled=True)
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return reply("不应发送")

    async with workspace(settings, model) as (app, client):
        state = app.state
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        item = outcome(project, "65")
        token = current_model_scope.set(ModelScope("different-owner"))
        try:
            assert (await scan(state, project, item))[0]["status"] == "blocked"
        finally:
            current_model_scope.reset(token)
        receipt = (await scan(state, project, item))[0]
        assert receipt["status"] == "queued"
        async with state.store.transaction():
            await state.store.db.execute(
                "UPDATE chat_checkpoints SET destination='https://previous.invalid' "
                "WHERE request_id=?",
                (receipt["request_id"],),
            )
    async with workspace(settings, model) as (app, client):
        result = (await scan(app.state, project, item))[0]
        assert result["status"] == "failed" and result["request_id"] == receipt["request_id"]
        assert len((await app.state.chat_queue.list(project["lead_id"], None))["requests"]) == 1
        assert not calls


async def test_cancelled_scan_cannot_revive_and_enqueue_rollback_is_atomic(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def interrupted(*args: Any) -> None:
        raise AgentError("test_failure", "模拟事务中断", 503)

    async with workspace(settings_factory(automation_enabled=True), lambda _: reply("测试")) as (
        app,
        client,
    ):
        state, store = app.state, app.state.store
        await state.project_service.close()
        project = await create(client)
        await enable(state, project)
        lead = project["lead_id"]
        a, b, c = (outcome(project, str(i)) for i in (91, 92, 93))
        with monkeypatch.context() as scoped:
            scoped.setattr("chemistry_agent.projects.continuation.append_event", interrupted)
            assert {r["status"] for r in await scan(state, project, a, b, c)} == {"blocked"}
        async with store.transaction():
            for table in ("messages", "chat_requests", "project_dispatches", "chat_checkpoints"):
                assert not await store._one(f"SELECT 1 FROM {table}")
            assert not await store._one("SELECT 1 FROM continuation_items WHERE request_id")
            await store.db.execute(
                "UPDATE continuation_items SET status='skipped' WHERE key=?", (a["key"],)
            )
            await store.db.execute("DELETE FROM continuation_items WHERE key=?", (b["key"],))
        result = await reconcile(state, project["id"], lead, [a, b, c])
        assert [result[item["key"]]["status"] for item in (a, b, c)] == [
            "skipped",
            "skipped",
            "queued",
        ]
        async with store.lock:
            committed = await store._one(
                "SELECT i.request_id,q.body FROM continuation_items i "
                "JOIN chat_requests q ON q.id=i.request_id WHERE i.key=?",
                (c["key"],),
            )
            assert committed["request_id"] == result[c["key"]]["request_id"]
            prompt = json.loads(committed["body"])["message"]
            assert '"job_id":"93"' in prompt and '"job_id":"91"' not in prompt
