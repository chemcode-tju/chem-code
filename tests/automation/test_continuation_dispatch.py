"""Background plan delivery must preserve input requested by the actual recipient."""

import asyncio
from typing import Any
from uuid import uuid4

import pytest
from test_slurm_jobs import cluster as cluster_fixture
from test_slurm_jobs import draft

from chemistry_agent.agents.adapters.service import BackendRouter
from chemistry_agent.agents.tools import ToolRegistry
from chemistry_agent.compute.execution import dispatch
from chemistry_agent.compute.execution.contracts import Delivery, DeliveryResult, OperationContext
from chemistry_agent.compute.execution.task_agents import ensure_session, task_session
from chemistry_agent.core.schemas import TokenUsage, ToolExecution
from chemistry_agent.monitoring.desktop_wake import DesktopWake
from chemistry_agent.monitoring.job_events import record_events
from chemistry_agent.monitoring.wait_ledger import WaitLedger
from chemistry_agent.storage.store import Store

cluster = cluster_fixture


class Recorder:
    def __init__(self) -> None:
        self.sessions: list[str] = []

    def available(self) -> bool:
        return True

    async def handle(self, delivery: Delivery) -> DeliveryResult:
        self.sessions.append(delivery.session_id)
        return DeliveryResult(answer="已核对")


async def ask(store: Store, parent: str, target: str, event: dict) -> None:
    run, _ = await store.begin_run(
        target, event_id=event["id"], event_session_id=parent if target != parent else None
    )
    question = ToolExecution(
        name="ask_user_question",
        call_id="choice",
        success=True,
        arguments={},
        result={"status": "awaiting_user", "question_id": "pick"},
    )
    await store.complete_run(target, run, [], "请确认", [question], TokenUsage())


@pytest.mark.parametrize("assigned", [False, True], ids=["parent", "task-agent"])
@pytest.mark.parametrize("hold", ["approval", "question"])
async def test_held_recipient_keeps_original_event_and_releases_capacity(
    cluster: tuple[Any, ...], monkeypatch: pytest.MonkeyPatch, assigned: bool, hold: str
) -> None:
    plans, _, root = cluster
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setattr(dispatch, "MAX_BACKGROUND_RUNS", 1)
    store = await Store.open(root / "delivery.sqlite3")
    plans.store = store
    router = BackendRouter(store, None, ToolRegistry(), root / "workspaces", "")
    await router.initialize()
    plans.agent = router
    parent = (await store.create_session("parent"))["id"]
    wake = plans.desktop_wake = DesktopWake(root, str(uuid4()), set(), set(), {parent})
    consumer = Recorder()
    plans.dispatcher.register("fixture", consumer)
    approval = None
    try:
        context = OperationContext(parent, str(uuid4()))
        nodes = [{"id": node, "title": node, "kind": "task"} for node in ("review", "analyze")]
        plan_id = await draft(plans, context, nodes)
        plan = plans.chat.load(parent, "plans", plan_id)
        preset = {"backend": "codex", "instance_id": "local-codex", "model": "test", "effort": ""}
        plan.update(delivery_adapter="fixture", task_agents={"analyze": preset})
        target = parent
        if assigned:
            plan["task_agents"]["review"] = preset
            target = await ensure_session(router, parent, plan, "review", None)
            assert not wake.allows(target)  # Authority belongs to the parent.
        plan["runtime"]["analyze"]["status"] = "running"
        record_events(plan)
        ledger = WaitLedger(store)
        await ledger.observe(parent, plan)
        if hold == "question":
            await ask(store, parent, target, await ledger.pending(parent, plan))
            plan["runtime"]["review"].update(generic_job_id="second", attempts=[{}])
            record_events(plan)
            await ledger.observe(parent, plan)
        else:
            approval = asyncio.create_task(
                router.approvals.ask(target, str(uuid4()), {"title": "核对审批"})
            )
            for _ in range(300):
                if pending := await router.approvals.list_pending(target):
                    break
                await asyncio.sleep(0.01)
            assert pending
        original = await ledger.pending(parent, plan)
        plan["runtime"]["analyze"]["status"] = "pending"
        record_events(plan)
        plans.save(parent, plan)
        await ledger.observe(parent, plan)
        await plans.dispatcher.deliver_now(parent, plan_id, "fixture", event_id=original["id"])
        assert not consumer.sessions
        await plans.dispatcher.offer(parent, plan)
        await asyncio.wait_for(asyncio.gather(*plans.dispatcher.tasks.values()), 3)
        independent = task_session(parent, plan_id, "analyze")
        assert consumer.sessions == [independent]
        for _ in range(2):
            await plans.dispatcher.offer(parent, plan)
            assert not plans.dispatcher.tasks
        held = await ledger.pending(parent, plan)
        assert held["id"] == original["id"] and held["status"] == "pending"
        assert not held["run_id"] and held["retries"] == 0
        if approval:
            assert not approval.done()
            await router.approvals.resolve(target, pending[0]["id"], False)
            assert not await approval
        else:
            assert await store._one(
                "SELECT 1 FROM pending_chat_questions WHERE session_id=?", (target,)
            )
            wake.background = False  # Normal foreground dispatch keeps its existing behavior.
        await plans.dispatcher.deliver_now(parent, plan_id, "fixture", event_id=original["id"])
        await plans.dispatcher.deliver_now(parent, plan_id, "fixture", event_id=original["id"])
        assert consumer.sessions == [independent, target]
        assert await ledger.pending(parent, plan) is None
        assert not (root / "scheduler.json").exists()
    finally:
        if approval and not approval.done():
            approval.cancel()
            await asyncio.gather(approval, return_exceptions=True)
        await plans.dispatcher.close()
        await store.close()
