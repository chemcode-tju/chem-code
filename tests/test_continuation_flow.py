"""Desktop lifecycle, coordinator and queue together. Never use a real scheduler or provider."""

import asyncio
import json
import os
import time
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import ExitStack, asynccontextmanager, contextmanager
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from test_project_lead import content, create, reply, wait_for
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.api import create_app
from chemistry_agent.compute.plans.authority import auto_queue
from chemistry_agent.compute.slurm.slurm_jobs import SlurmJobs
from chemistry_agent.compute.ssh.ssh_profiles import write_private
from chemistry_agent.desktop import COOKIE, TOKEN_HEADER, DesktopAccess, DesktopSettings
from chemistry_agent.monitoring.continuation_snapshot import windows_lease
from chemistry_agent.monitoring.desktop_wake import DesktopWake
from chemistry_agent.projects.scope import current_project, external_review

ENDPOINT = "/api/job-monitor/continuation"
HOST = "simulation"
JOB = "45_7"
SUBMITTED = "2026-12-27T10:12:18"


@contextmanager
def running_monitor(folder: Path) -> Iterator[None]:
    """Exercise the same native lock that the desktop checks before a wake."""
    path = folder / "worker.lock"
    if os.name == "nt":
        with windows_lease(path) as owned:
            assert owned
            yield
    else:
        import fcntl

        with path.open("wb") as worker:
            fcntl.flock(worker, fcntl.LOCK_EX)
            yield


@asynccontextmanager
async def launched(
    settings: DesktopSettings, model: Callable, wake: DesktopWake | None = None
) -> AsyncIterator[tuple[FastAPI, httpx.AsyncClient]]:
    """Use the real authenticated ASGI desktop entry point without opening any sockets."""
    app = create_app(settings, transport=httpx.MockTransport(model))
    app.state.desktop_wake = wake
    token = uuid4().hex
    access = DesktopAccess(app, token, settings.port, wake=wake)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=access),
            base_url=access.origin,
            headers={TOKEN_HEADER: token},
            cookies={COOKIE: token},
        ) as client,
    ):
        assert (await client.get("/__desktop/ready")).text == "ready"
        yield app, client


def snapshot(folder: Path, *, terminal: bool) -> None:
    now = time.time()
    job = {"id": JOB, "name": "private_job_name", "submitted": SUBMITTED, "state": "RUNNING"}
    done = {**job, "state": "COMPLETED", "ended": "2026-12-27T10:34:19", "exitCode": "0:0"}
    record = {
        "alias": HOST,
        "account": "researcher",
        "checked": now,
        "accounting": True,
        "jobs": [] if terminal else [job],
        "recent": [done] if terminal else [],
    }
    write_private(
        folder / "snapshot.json",
        {
            "version": 1,
            "running": True,
            "paused": False,
            "wake_enabled": True,
            "updated": now,
            "interval": 60,
            "selected": [HOST],
            "hosts": {HOST: record},
        },
    )


async def test_follow_quit_wake_verify_approve_resume_and_quiet(
    settings_factory: Callable, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = DesktopSettings(
        **settings_factory(
            automation_enabled=True, research_memory_enabled=False, slurm_history_hosts=""
        ).model_dump()
    )
    folder = settings.monitor_folder
    monkeypatch.setenv("LOCALAPPDATA", str(folder.parent))
    write_private(
        settings.platform_path / "environments/registry.json",
        {"environments": [{"id": HOST, "name": HOST, "transport": "ssh", "ssh_alias": HOST}]},
    )
    snapshot(folder, terminal=False)
    approved_model = "project-model-test"
    calls, reports = [], []
    identity = {
        "cluster": "lab",
        "user": "researcher",
        "scheduler_job_id": JOB,
        "submitted_at": SUBMITTED,
        "remote_directory": "/lab/private/work",
    }
    correct_attempt = False

    async def slurm(self: SlurmJobs, host: str, request: dict) -> dict:
        assert host == HOST and request["action"] == "observe_external"
        assert request["scheduler_job_id"] == JOB
        calls.append(request)
        if "identity" not in request:
            assert request["submitted_at"] == SUBMITTED
            return {"known": True, "terminal": False, "identity": identity}
        assert request["identity"] == identity
        return {
            "known": True,
            "terminal": True,
            "scheduler_state": "COMPLETED",
            "finished_ok": True,
            "identity": identity if correct_attempt else {**identity, "user": "other"},
        }

    def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        assert external_review.get()
        reports.append((data, current_project.get(), auto_queue.get(), shell_grant.get()))
        return reply("已核对调度记录，输出待复查。")

    monkeypatch.setattr(SlurmJobs, "request", slurm)
    monkeypatch.setattr("chemistry_agent.monitoring.continuation.POLL", 0.05)
    monkeypatch.setattr("chemistry_agent.monitoring.desktop_wake.QUIET_SECONDS", 0)
    with ExitStack() as worker:
        worker.enter_context(running_monitor(folder))
        async with launched(settings, model) as (_, client):
            project = await create(client)
            unrelated = await create(client, name="无关项目")
            lead = project["lead_id"]
            model_url = f"/sessions/{lead}/model"
            (await client.put(model_url, json={"model": approved_model})).raise_for_status()
            settings_url = f"{ENDPOINT}/projects/{project['id']}"
            data = (await client.get(ENDPOINT)).raise_for_status().json()
            assert data["assistant"]["running"] and data["available"][0]["job_id"] == JOB
            assert not any(p["enabled"] for p in data["projects"])
            policy = {
                "enabled": True,
                "paused_until": 0,
                "on_failure": True,
                "instruction": "检查输出完整性",
                "revision": 0,
            }
            (await client.put(settings_url, json=policy)).raise_for_status()
            follow = {
                "project_id": project["id"],
                "host": HOST,
                "job_id": JOB,
                "submitted": SUBMITTED,
            }
            response = (await client.post(f"{ENDPOINT}/follows", json=follow)).raise_for_status()
            watching = response.json()["jobs"]
            assert len(watching) == 1 and watching[0]["status"] == "watching"
            key = watching[0]["key"]
            assert len(calls) == 1 and not reports

        # The app has stopped. Only the helper writes its observation and launch request.
        manifest = (folder / "manifest.json").read_text()
        assert [r["key"] for r in json.loads(manifest)["entries"]] == [key]
        assert "private_job_name" not in manifest and "检查输出完整性" not in manifest
        nonce = str(uuid4())
        write_private(
            folder / "wake-request.json",
            {"version": 1, "nonce": nonce, "keys": [key], "created": time.time()},
        )
        assert DesktopWake.admit(settings) is None  # still running in the queue
        snapshot(folder, terminal=True)
        worker.close()
        assert DesktopWake.admit(settings) is None  # a stopped helper cannot wake this app
        worker.enter_context(running_monitor(folder))
        wake = DesktopWake.admit(settings)
        assert wake and wake.allows(lead) and not wake.allows(unrelated["lead_id"])

        async with launched(settings, model, wake) as (app, client):
            # A successful-looking snapshot alone cannot start inference.
            await wait_for(
                client,
                ENDPOINT,
                lambda d: d["jobs"] and d["jobs"][0]["status"] == "blocked",
            )
            assert not reports and len(calls) >= 2
            assert not (folder / "wake-ack.json").exists()
            assert (await client.get("/__desktop/monitor")).text == "busy"
            approval_url = f"/api/agents/sessions/{lead}/approvals"
            approval = asyncio.create_task(
                app.state.agent_backends.approvals.ask(lead, str(uuid4()), {"title": "已有审批"})
            )
            try:
                page = await wait_for(client, approval_url, lambda d: d["items"])
                identifier = page["items"][0]["id"]
                correct_attempt = True
                (await client.post(f"{ENDPOINT}/check")).raise_for_status()
                await wait_for(
                    client,
                    ENDPOINT,
                    lambda d: d["events"] and d["events"][0]["status"] == "blocked",
                )
                assert (await client.get("/__desktop/monitor")).text == "approval"
                assert not approval.done() and not reports
                decided = await client.post(
                    f"{approval_url}/{identifier}", json={"approved": False}
                )
                assert decided.status_code == 200 and not await approval
            finally:
                if not approval.done():
                    approval.cancel()
                    await asyncio.gather(approval, return_exceptions=True)

            (await client.post(f"{ENDPOINT}/check")).raise_for_status()
            result = await wait_for(
                client, ENDPOINT, lambda d: d["events"] and d["events"][0]["status"] == "delivered"
            )
            assert not result["jobs"] and len(result["events"]) == 1
            event = result["events"][0]
            assert event["request_id"] and event["success"] and event["state"] == "COMPLETED"
            assert len(reports) == 1
            sent, scope, queue, shell = reports[0]
            assert sent["model"] == approved_model and scope.generated and scope.session_id == lead
            assert not queue and not shell
            assert not external_review.get()
            assert JOB in content(sent) and policy["instruction"] in content(sent)
            assert "private_job_name" not in content(sent) and "/lab/private/work" not in content(
                sent
            )
            page = (await client.get(f"/sessions/{lead}")).json()
            assert [row["role"] for row in page["messages"]] == ["assistant", "assistant"]
            assert "已核对调度记录" in content(page)
            assert not (await client.get(f"/sessions/{unrelated['lead_id']}")).json()["messages"]
            # A periodic check may still hold the coordinator lock on this tick.
            for _ in range(150):
                status = await client.get("/__desktop/monitor")
                if status.text != "busy":
                    break
                await asyncio.sleep(0.02)
            assert status.text == "idle"
            ack = json.loads((folder / "wake-ack.json").read_text())
            assert ack["nonce"] == nonce and ack["keys"] == [key]

        assert DesktopWake.admit(settings) is None
        async with launched(settings, model) as (_, client):
            (await client.post(f"{ENDPOINT}/check")).raise_for_status()
            overview = (await client.get(ENDPOINT)).json()
            assert [r["request_id"] for r in overview["events"]] == [event["request_id"]]
            receipts = (await client.get(f"/sessions/{lead}/chat-requests")).json()["requests"]
            assert len(receipts) == len(reports) == 1 and receipts[0]["status"] == "completed"
