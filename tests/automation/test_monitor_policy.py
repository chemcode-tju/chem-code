"""The queue page, running jobs, history and wake-ups have distinct clocks."""

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi.testclient import TestClient

from chemistry_agent.api import create_app
from chemistry_agent.compute.plans.service import CalculationPlans
from chemistry_agent.compute.slurm.job_history import JobHistory
from chemistry_agent.monitoring.monitor_policy import Timing

LOCAL = {"base_url": "http://localhost", "client": ("127.0.0.1", 9090)}
INBOX = "/api/automation/notifications"
POLICY = "/api/job-monitor/settings"


def test_inbox_projects_real_milestones_and_scopes_receipts(settings_factory):
    settings = settings_factory(automation_enabled=True)
    app = create_app(settings)
    with TestClient(app, **LOCAL) as client:
        session = client.post("/sessions", json={"title": "Cu(111)"}).json()["id"]
        progress = app.state.calculation_chat.progress
        plan = str(uuid4())

        def insert(step: str, status: str, owner: str = session) -> None:
            with progress.connect() as db:
                progress.insert(
                    db,
                    owner,
                    plan,
                    step,
                    "step",
                    status,
                    step,
                    {"scheduler_job_id": "83203", "error": "internal text"},
                    step + status,
                )

        insert("path", "running")
        insert("path", "unconverged")
        insert("path", "unconverged")
        insert("result", "blocked")
        insert("relax", "completed")
        insert("removed", "failed", str(uuid4()))
        assert app.state.task_monitor is None
        assert client.get(INBOX + "?summary=true").json() == {"unread": 3}
        page = client.get(INBOX + "?limit=1").json()
        assert page["totals"] == {"normal": 1, "exception": 2}
        assert len(page["events"]) == 2 and "internal text" not in str(page)
        notice = page["events"][0]
        assert notice["node_id"] == "result" and notice["plan_id"] == plan
        assert notice["scheduler_job_id"] == "83203"
        read = f"{INBOX}/{notice['id']}/read"
        assert client.post(read, headers={"origin": "https://example.org"}).status_code == 403
        for _ in range(2):
            client.post(read).raise_for_status()
        assert len(client.get(INBOX + "?unread_only=true").json()["events"]) == 2
        insert("new", "failed")
        client.post(INBOX + "/read-all", params={"through": page["through"]}).raise_for_status()
        assert client.post(INBOX + "/progress-9999/read").status_code == 404
    with TestClient(create_app(settings), **LOCAL) as client:
        unread = client.get(INBOX + "?unread_only=true").json()
        assert unread["unread"] == 1 and unread["events"][0]["node_id"] == "new"


def test_monitor_settings_have_separate_persistent_intervals(settings_factory):
    settings = settings_factory(automation_enabled=True, slurm_history_hosts="")
    app = create_app(settings)
    with TestClient(app, **LOCAL) as client:
        data = client.get(POLICY).json()
        assert (
            data["timing"]
            == data["defaults"]
            == {
                "queue_seconds": 60,
                "job_seconds": 30,
                "history_seconds": 21600,
                "revision": 0,
            }
        )
        assert data["platform_running"] and not data["history"]["running"]
        assert not data["active_jobs"] and not data["wakes"]["count"]
        change = {"queue_seconds": 0, "job_seconds": 7200, "history_seconds": 3600, "revision": 0}
        assert (
            client.put(POLICY, json={}, headers={"origin": "https://example.org"}).status_code
            == 403
        )
        assert client.put(POLICY, json={}).status_code == 422
        assert client.put(POLICY, json=change | {"job_seconds": 0}).status_code == 422
        saved = client.put(POLICY, json=change).json()
        assert saved["timing"] == change | {"revision": 1}
        assert not saved["history"]["running"] and not saved["wakes"]["count"]
        assert client.put(POLICY, json=change).status_code == 409
        assert app.state.calculation_chat.plans.timing.job_seconds == 7200
        assert app.state.job_history.interval == 3600
    with TestClient(create_app(settings), **LOCAL) as client:
        assert client.get(POLICY).json()["timing"] == saved["timing"]
        assert client.get("/api/job-monitor/hosts").json()["timing"] == saved["timing"]


async def test_inspection_respects_actual_job_interval():
    inspect = AsyncMock(return_value={"status": "running", "terminal": False})
    plans = SimpleNamespace(
        timing=Timing(job_seconds=7200),
        slurm=SimpleNamespace(inspect=inspect),
        generic_snapshot=CalculationPlans.generic_snapshot,
    )
    state = {
        "generic_job_id": "job",
        "polled_at": (datetime.now(UTC) - timedelta(minutes=90)).isoformat(),
    }
    await CalculationPlans.inspect_job(plans, "session", {}, {}, state)
    inspect.assert_not_awaited()
    plans.timing = Timing(job_seconds=3600)
    await CalculationPlans.inspect_job(plans, "session", {}, {}, state)
    await CalculationPlans.inspect_job(plans, "session", {}, {}, state)
    inspect.assert_awaited_once_with("session", "job", release_waiter=True)


async def test_history_edits_reschedule_without_triggering_collection(settings_factory):
    history = JobHistory(SimpleNamespace(settings=settings_factory()))
    waiting = asyncio.create_task(history.wait_for_next(True))
    try:
        await asyncio.sleep(0)
        initial = history.next_at
        history.set_interval(3600)
        for _ in range(12):
            if history.next_at != initial:
                break
            await asyncio.sleep(0)
        assert initial - history.next_at == 18000
        assert not waiting.done()
    finally:
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)
