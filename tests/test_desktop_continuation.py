"""Exercise the real plan executor, private desktop handshake and multi-job subscriptions."""

import asyncio
import json
import time
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from automation.test_slurm_jobs import LocalSlurm, draft, job, tick
from automation.test_slurm_jobs import cluster as cluster
from test_continuation_flow import (
    ENDPOINT,
    HOST,
    JOB,
    SUBMITTED,
    launched,
    running_monitor,
    snapshot,
)
from test_project_lead import content, create, reply
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.slurm.slurm_jobs import SlurmJobs
from chemistry_agent.compute.ssh.ssh_profiles import write_private
from chemistry_agent.core.errors import AgentError
from chemistry_agent.desktop import DesktopSettings
from chemistry_agent.monitoring.desktop_wake import DesktopWake


@pytest.fixture
def desktop(settings_factory: Callable) -> DesktopSettings:
    settings = DesktopSettings(
        **settings_factory(
            automation_enabled=True, research_memory_enabled=False, slurm_history_hosts=""
        ).model_dump()
    )
    write_private(
        settings.platform_path / "environments/registry.json",
        {
            "environments": [
                {"id": name, "name": name, "transport": "ssh", "ssh_alias": name}
                for name in (HOST, "test")
            ]
        },
    )
    snapshot(settings.monitor_folder, terminal=False)
    return settings


async def configure(client: httpx.AsyncClient, project: dict, **changes: object) -> dict:
    policy = {
        "enabled": True,
        "revision": 0,
        "on_failure": True,
        "instruction": "先看取回的文件再继续",
        "paused_until": 0,
    }
    url = f"{ENDPOINT}/projects/{project['id']}"
    return (await client.put(url, json=policy | changes)).raise_for_status().json()


def entries(folder: Path) -> list[dict]:
    manifest = folder / "manifest.json"
    assert manifest.stat().st_mode & 0o077 == 0
    return json.loads(manifest.read_bytes())["entries"]


def reject_model(_: httpx.Request) -> httpx.Response:
    raise AssertionError("No turn is expected")


async def test_runtime_overview_needs_a_live_tray(desktop: DesktopSettings) -> None:
    async with launched(desktop, reject_model) as (_, client):
        path = "/api/hosting/monitors"
        before = (await client.get(path)).json()
        assert before["monitors"] == []
        assert before["assistant"]["running"] is False
        records = desktop.platform_path / "chat" / str(uuid4()) / "slurm_jobs"
        write_private(records / "active.json", {"monitor": {"host": HOST, "handoff": True}})
        write_private(records / "complete.json", {"terminal": True})
        (records / "broken.json").write_text("{", encoding="utf-8")
        with running_monitor(desktop.monitor_folder):
            response = await client.get(path)
            response.raise_for_status()
            assert response.json()["unreadable"] == 1
            assert response.json()["monitors"] == [
                {"host": HOST, "jobs": 1, "handoffs": 1, "errors": []}
            ]
            helper = response.json()["assistant"]
            assert helper["running"] and helper["wake_enabled"]
            assert len(helper["hosts"]) == 1
            row = helper["hosts"][0]
            assert row["id"] == HOST and row["running"] == 1
            assert row["accounting"] and not row["stale"]
            assert not {"jobs", "account", "recent", "alias"} & row.keys()
            assert "private_job_name" not in response.text and "researcher" not in response.text
        assert not (await client.get(path)).json()["assistant"]["running"]


async def test_reopen_goes_to_conversation_needing_input_once(desktop: DesktopSettings) -> None:
    async with launched(desktop, reject_model) as (_, client):
        project = await create(client)
    lead = project["lead_id"]
    wake = DesktopWake(
        desktop.monitor_folder, str(uuid4()), {str(uuid4())}, {project["id"]}, {lead}
    )
    async with launched(desktop, reject_model, wake) as (_, client):
        wake.attention = lead
        start = await client.get("/__desktop/start")
        assert start.status_code == 303 and start.headers["location"] == f"/?session={lead}"
        assert (await client.get("/__desktop/start")).headers["location"] == "/"


async def test_native_plan_quit_then_use_original_lead_once(
    desktop: DesktopSettings, cluster: tuple, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Use a temporary filesystem scheduler and an in-process completion endpoint."""
    fcntl = pytest.importorskip("fcntl")
    _, _, temp = cluster
    folder = desktop.monitor_folder
    turns = []

    def model(request: httpx.Request) -> httpx.Response:
        turns.append(json.loads(request.content))
        return reply("已检查原始输出。")

    monkeypatch.setattr(SlurmJobs, "hosts", LocalSlurm.hosts)
    monkeypatch.setattr(SlurmJobs, "request", LocalSlurm.request)
    monkeypatch.setattr("chemistry_agent.compute.plans.service.PLAN_SWEEP_SECONDS", 3600)
    async with launched(desktop, model) as (app, client):
        await app.state.continuation.stop()
        project = await create(client)
        lead = project["lead_id"]
        await configure(client, project)
        plans = app.state.calculation_chat.plans
        ctx = ToolContext(lead, str(uuid4()))
        plan = await draft(plans, ctx, [job(temp)])
        started = await tick(plans, ctx, plan)
        attempt = started["runtime"]["compute"]
        assert attempt["status"] == "running" and not turns
        # No manually requested refresh after submission. The final checkpoint must find it.

    (item,) = entries(folder)
    assert item["host"] == "test" and item["source"] == "plan"
    assert item["name"] == f"chem-{attempt['generic_job_id']}" and item["user"]
    assert item["job_id"] == "100"
    now = time.time()
    evidence = {
        "name": item["name"],
        "id": "100",
        "submitted": SUBMITTED,
        "state": "COMPLETED",
        "ended": "2026-12-27T10:35:00",
        "exitCode": "0:0",
    }
    data = {
        "version": 1,
        "running": True,
        "wake_enabled": True,
        "updated": now,
        "interval": 60,
        "selected": ["test"],
        "hosts": {
            "test": {
                "alias": "test",
                "account": item["user"],
                "checked": now,
                "accounting": True,
                "jobs": [],
                "confirmed": [evidence],
            },
        },
    }
    nonce = str(uuid4())
    request = {"version": 1, "nonce": nonce, "keys": [item["key"]], "created": now}
    with (folder / "worker.lock").open("wb") as worker:
        fcntl.flock(worker, fcntl.LOCK_EX)
        write_private(folder / "wake-request.json", request)
        write_private(folder / "snapshot.json", data)
        wake = DesktopWake.admit(desktop)
        assert wake and wake.allows(lead)
        async with launched(desktop, model, wake) as (app, client):
            monitor = app.state.continuation
            plans = app.state.calculation_chat.plans
            for _ in range(125):
                await asyncio.sleep(0.02)
                await monitor.refresh()
                result = (await client.get(ENDPOINT)).json()
                if result["events"] and result["events"][0]["status"] == "delivered":
                    break
            assert result["events"][0]["detail"] == "主对话已通过原方案接续", result["events"]
            assert not result["jobs"] and entries(folder) == []
            assert len(turns) == 1 and "先看取回的文件再继续" in content(turns[0])
            assert len(json.loads((temp / "scheduler.json").read_bytes())) == 1
            assert not (await client.get(f"/sessions/{lead}/chat-requests")).json()["requests"]
            assert plans.chat.load(lead, "plans", plan)["status"] == "completed"
            await wake.status(app.state)
            assert json.loads((folder / "wake-ack.json").read_bytes())["nonce"] == nonce
        assert DesktopWake.admit(desktop) is None
        async with launched(desktop, model) as (app, client):
            await app.state.continuation.refresh()
            assert not (await client.get(ENDPOINT)).json()["jobs"] and len(turns) == 1


def observe(host: str, request: dict) -> dict:
    assert host == HOST and request["action"] == "observe_external"
    return {
        "known": True,
        "terminal": False,
        "identity": {
            "cluster": "test",
            "user": "researcher",
            "scheduler_job_id": request["scheduler_job_id"],
            "submitted_at": SUBMITTED,
            "remote_directory": "/lab/only-read",
        },
    }


def allocation(job_id: str = JOB) -> dict:
    return {"host": HOST, "job_id": job_id, "submitted": SUBMITTED}


async def test_batch_errors_pause_and_remove_are_scoped(
    desktop: DesktopSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    fcntl = pytest.importorskip("fcntl")
    folder = desktop.monitor_folder
    calls = []

    async def probe(self: SlurmJobs, host: str, request: dict) -> dict:
        calls.append(request["scheduler_job_id"])
        if request["scheduler_job_id"] == "74":
            raise AgentError("job_ssh_failed", "raw transport diagnostic", 503)
        return observe(host, request)

    monkeypatch.setattr(SlurmJobs, "request", probe)
    raw = json.loads((folder / "snapshot.json").read_bytes())
    jobs = raw["hosts"][HOST]["jobs"]
    jobs.extend([jobs[0] | {"id": job_id} for job_id in ("67", "74")])
    write_private(folder / "snapshot.json", raw)
    with (folder / "worker.lock").open("wb") as worker:
        fcntl.flock(worker, fcntl.LOCK_EX)
        async with launched(desktop, reject_model) as (app, client):
            await app.state.continuation.stop()
            project = await create(client)
            other = await create(client, name="无关")
            cfg = await configure(client, project)
            assert len(cfg["available"]) == 3
            url = f"{ENDPOINT}/follows/batch"
            body = {
                "project_id": project["id"],
                "jobs": [allocation(x) for x in (JOB, JOB, "67", "74", "84")],
            }
            assert (
                await client.post(url, json=body, headers={"origin": "https://invalid.test"})
            ).status_code == 403
            assert (
                await client.post(url, json=body | {"jobs": [allocation()] * 51})
            ).status_code == 422
            assert not calls
            result = (await client.post(url, json=body)).raise_for_status().json()
            assert len(calls) == 3 and len(entries(folder)) == 2
            assert "raw transport diagnostic" not in str(result)
            assert result["batch"]["changed"] == 2 and len(result["jobs"]) == 2
            assert {e["job_id"] for e in result["batch"]["errors"]} == {"74", "84"}
            assert (await client.post(url, json=body)).json()["batch"]["changed"] == 0
            until = int(time.time() + 3600)
            paused = await configure(client, project, revision=1, paused_until=until)
            assert all(r["status"] == "paused" for r in paused["jobs"])
            assert all(r["resume_at"] == until for r in entries(folder))
            obsolete = await client.put(
                f"{ENDPOINT}/projects/{project['id']}",
                json={
                    "revision": 1,
                    "enabled": False,
                    "on_failure": False,
                    "paused_until": 0,
                    "instruction": "",
                },
            )
            assert obsolete.status_code == 409
            await configure(client, project, revision=2, enabled=False)
            assert not entries(folder)
            await configure(client, project, revision=3, on_failure=False)
            assert len(entries(folder)) == 2 and not any(r["on_failure"] for r in entries(folder))
            keys = [entry["key"] for entry in entries(folder)]
            remove = f"{ENDPOINT}/follows/remove"
            denied = (
                await client.post(remove, json={"project_id": other["id"], "keys": keys})
            ).json()
            assert not denied["batch"]["changed"] and len(entries(folder)) == 2
            updated = (
                await client.post(remove, json={"project_id": project["id"], "keys": keys + keys})
            ).json()
            assert updated["batch"] == {"changed": 2, "errors": []}
            assert not entries(folder) and not updated["jobs"]
            assert len(updated["events"]) == 2 and all(
                e["status"] == "skipped" for e in updated["events"]
            )


async def test_cancel_during_slow_ssh_does_not_wait_or_revive_follow(
    desktop: DesktopSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    fcntl = pytest.importorskip("fcntl")
    folder = desktop.monitor_folder
    started, release = asyncio.Event(), asyncio.Event()

    async def slow(self: SlurmJobs, host: str, request: dict) -> dict:
        result = observe(host, request)
        if "identity" in request:
            started.set()
            await release.wait()
            result.update(terminal=True, scheduler_state="COMPLETED", finished_ok=True)
        return result

    monkeypatch.setattr(SlurmJobs, "request", slow)
    with (folder / "worker.lock").open("wb") as worker:
        fcntl.flock(worker, fcntl.LOCK_EX)
        async with launched(desktop, reject_model) as (app, client):
            monitor = app.state.continuation
            await monitor.stop()
            project = await create(client)
            await configure(client, project)
            url = f"{ENDPOINT}/follows"
            (
                await client.post(url, json=allocation() | {"project_id": project["id"]})
            ).raise_for_status()
            key = entries(folder)[0]["key"]
            snapshot(folder, terminal=True)
            pending = asyncio.create_task(monitor.refresh())
            try:
                await asyncio.wait_for(started.wait(), 1)
                response = await asyncio.wait_for(client.delete(f"{url}/{key}"), 1)
                assert response.status_code == 200 and not entries(folder)
            finally:
                release.set()
                await pending
            report = (await client.get(ENDPOINT)).json()
            assert not report["jobs"] and report["events"][0]["status"] == "skipped"
            assert not report["events"][0]["request_id"] and not entries(folder)
