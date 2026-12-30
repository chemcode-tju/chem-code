"""End-to-end project milestones with an isolated desktop, scheduler and provider."""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from test_continuation_flow import ENDPOINT, HOST, SUBMITTED, launched, running_monitor
from test_project_lead import content, create, reply, wait_for
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.adapters.codex_milestone import resumed_planner
from chemistry_agent.agents.adapters.transport import CodexTransport
from chemistry_agent.analysis import result_fetch
from chemistry_agent.analysis.result_fetch import FetchedFile, FetchResult
from chemistry_agent.compute.slurm.slurm_remote import TERMINAL_STATES
from chemistry_agent.compute.ssh.ssh_profiles import write_private
from chemistry_agent.core.errors import AgentError
from chemistry_agent.desktop import DesktopSettings
from chemistry_agent.monitoring.desktop_wake import DesktopWake
from chemistry_agent.projects.dispatch import session_project
from chemistry_agent.projects.scope import current_project, external_review

JOBS = ["501_1", "501_2", "502_1"]
SCHEDULE = f"{ENDPOINT}/batches"


class Cluster:
    def __init__(self, settings: DesktopSettings) -> None:
        self.settings = settings
        self.folder = settings.monitor_folder
        self.states = dict.fromkeys(JOBS, "RUNNING")
        self.fetched = []
        self.prompts = []
        self.block = asyncio.Event()
        self.block.set()
        self.changed_host = False

    def observe(self, *, modern: bool = True, omit: str = "") -> None:
        now = time.time()
        record = {
            "alias": HOST,
            "account": "lab",
            "checked": now,
            "accounting": True,
            "jobs": [],
            "recent": [],
            "confirmed": [],
        }
        for job, state in self.states.items():
            if job == omit:
                continue
            row = {"id": job, "name": "remote text", "submitted": SUBMITTED, "state": state}
            if state in TERMINAL_STATES:
                row.update(
                    ended="2026-12-27T11:00:00", exitCode="1:0" if state == "FAILED" else "0:0"
                )
                record["confirmed"].append(row)
            else:
                record["jobs"].append(row)
        write_private(
            self.folder / "snapshot.json",
            {
                "version": 1,
                "running": True,
                "paused": False,
                "wake_enabled": True,
                "updated": now,
                "batch_protocol": int(modern),
                "interval": 60,
                "selected": [HOST],
                "hosts": {HOST: record},
            },
        )

    async def lookup(
        self,
        state: Any,
        host: str,
        job_id: str,
        *,
        submitted_at: str = "",
        alias: str = "",
        user: str = "",
        allow_active: bool = False,
    ) -> dict:
        assert host == alias == HOST and user == "lab" and allow_active
        if job_id not in self.states or submitted_at not in ("", SUBMITTED):
            raise AgentError("history_mismatch", "unknown")
        status = self.states[job_id]
        terminal = status in TERMINAL_STATES
        return {
            "source": "follow",
            "history": True,
            "host": HOST,
            "alias": HOST,
            "user": "lab",
            "submitted": SUBMITTED,
            "title": "remote text",
            "job_id": job_id,
            "name": "",
            "state": status,
            "status": "observed" if terminal else "watching",
            "exit_code": ("1:0" if status == "FAILED" else "0:0") if terminal else "",
            "success": status == "COMPLETED" if terminal else None,
            "identity": {
                "cluster": "elsewhere" if self.changed_host else "private-cluster",
                "scheduler_job_id": job_id,
                "submitted_at": SUBMITTED,
                "remote_directory": "/private/lab/x",
                "user": "lab",
            },
        }

    async def fetch(self, state: Any, item: dict, *, patterns: tuple) -> FetchResult:
        assert item["status"] == "observed" and item["source"] == "follow"
        self.fetched.append(item["job_id"])
        await self.block.wait()
        raw = b"epoch,loss\n1,0.025\n2,0.012\n"
        return FetchResult((FetchedFile("training.csv", raw, len(raw)),))

    def model(self, request: httpx.Request) -> httpx.Response:
        assert external_review.get() and current_project.get().generated
        data = json.loads(request.content)
        self.prompts.append(content(data))
        return reply("这一批需要复核失败构型。")

    def request(self, keys: list[str]) -> str:
        nonce = str(uuid4())
        write_private(
            self.folder / "wake-request.json",
            {
                "version": 1,
                "created": time.time(),
                "keys": keys,
                "nonce": nonce,
            },
        )
        return nonce

    def manifest(self) -> list[dict]:
        return json.loads((self.folder / "manifest.json").read_text())["entries"]


@pytest.fixture
def cluster(settings_factory: Callable, monkeypatch: pytest.MonkeyPatch) -> Iterator[Cluster]:
    settings = DesktopSettings(
        **settings_factory(
            automation_enabled=True,
            research_memory_enabled=False,
            slurm_history_hosts="",
        ).model_dump()
    )
    monkeypatch.setenv("LOCALAPPDATA", str(settings.monitor_folder.parent))
    write_private(
        settings.platform_path / "environments/registry.json",
        {"environments": [{"id": HOST, "name": HOST, "transport": "ssh", "ssh_alias": HOST}]},
    )
    instance = Cluster(settings)
    instance.observe()
    monkeypatch.setattr(result_fetch, "observe_history", instance.lookup)
    monkeypatch.setattr(result_fetch, "fetch_results", instance.fetch)
    monkeypatch.setattr("chemistry_agent.monitoring.continuation.POLL", 0.04)
    monkeypatch.setattr("chemistry_agent.monitoring.desktop_wake.QUIET_SECONDS", 0)
    with running_monitor(instance.folder):
        yield instance


async def enable(client: httpx.AsyncClient, *, collect: bool = True) -> tuple[dict, dict]:
    project = await create(client)
    settings = {
        "enabled": True,
        "on_failure": True,
        "paused_until": 0,
        "instruction": "复核证据",
        "collection": {"enabled": collect, "mode": "lead"},
        "revision": 0,
    }
    (await client.put(f"{ENDPOINT}/projects/{project['id']}", json=settings)).raise_for_status()
    return project, {
        "project_id": project["id"],
        "host": HOST,
        "job_ids": JOBS,
        "title": "研究批次",
        "instruction": "区分作业和帧",
    }


async def enroll(client: httpx.AsyncClient, data: dict) -> dict:
    response = await client.post(SCHEDULE, json=data)
    assert response.status_code == 200, response.text
    return response.json()["batch"]


async def wait_for_report(client: httpx.AsyncClient, expected: str = "delivered") -> dict:
    """The first chart in a fresh HOME also indexes installed fonts on macOS."""
    deadline = asyncio.get_running_loop().time() + 45
    while True:
        view = (await client.get(ENDPOINT)).raise_for_status().json()
        batch = view["batches"][0]
        if batch["status"] == expected:
            return view
        if batch["status"] in {"failed", "cancelled", "delivered"}:
            raise AssertionError(batch)
        if asyncio.get_running_loop().time() >= deadline:
            raise AssertionError(batch)
        await asyncio.sleep(0.1)


async def test_wake_whole_cohort_once_reopen_and_replay(cluster: Cluster) -> None:
    async with launched(cluster.settings, cluster.model) as (app, client):
        project, data = await enable(client)
        group = await enroll(client, data)
        assert group["status"] == "watching" and group["done"] == 0
        cluster.states[JOBS[0]] = "FAILED"
        cluster.states[JOBS[1]] = "CANCELLED"
        cluster.observe(omit=JOBS[2])
        await app.state.continuation.refresh()
        view = (await client.get(ENDPOINT)).json()
        assert not view["events"] and not view["jobs"] and not view["available"]
        assert view["batches"][0]["done"] == 2
        assert not cluster.fetched and not cluster.prompts
    manifest = cluster.manifest()
    assert len(manifest) == 3 and {r["batch_size"] for r in manifest} == {3}
    assert {r["batch_id"] for r in manifest} == {group["id"]}
    assert "remote text" not in str(manifest) and "区分作业和帧" not in str(manifest)
    keys = [e["key"] for e in manifest]
    cluster.request(keys)
    assert not DesktopWake.admit(cluster.settings)
    cluster.states[JOBS[2]] = "COMPLETED"
    cluster.observe()
    cluster.request(keys[1:])
    assert not DesktopWake.admit(cluster.settings)
    nonce = cluster.request(keys)
    wake = DesktopWake.admit(cluster.settings)
    assert wake and wake.keys == set(keys)
    async with launched(cluster.settings, cluster.model, wake) as (app, client):
        view = await wait_for_report(client)
        complete = view["batches"][0]
        assert complete["done"] == 3 and complete["report_id"].startswith("note:")
        assert not view["events"] and not view["jobs"]
        assert sorted(cluster.fetched) == JOBS
        assert len(cluster.prompts) == 1
        text = cluster.prompts[0]
        assert all(job in text for job in JOBS)
        assert "区分作业和帧" in text and "复核证据" in text
        assert "remote text" not in text and "/private/lab/" not in text
        url = f"/api/projects/{project['id']}/space?collection={group['id']}"
        materials = (await client.get(url)).raise_for_status().json()["items"]
        selected = [item for item in materials if item.get("collection_key") == group["id"]]
        reports = [item for item in selected if item["kind"] == "report"]
        assert len(reports) == 1 and reports[0]["id"] == complete["report_id"]
        assert reports[0]["run_id"] and "这一批需要复核" in reports[0]["body"]
        assert all(job in reports[0]["body"] for job in JOBS)
        assert any(row.get("path") == "batch-jobs.csv" for row in selected)
        assert len([row for row in selected if row.get("path", "").endswith("training.csv")]) == 3
        for _ in range(200):
            status = (await client.get("/__desktop/monitor")).text
            if status == "idle":
                break
            await asyncio.sleep(0.02)
        assert status == "idle"
        ack = json.loads((cluster.folder / "wake-ack.json").read_text())
        assert ack["nonce"] == nonce and sorted(ack["keys"]) == sorted(keys)
    assert DesktopWake.admit(cluster.settings) is None and not cluster.manifest()
    async with launched(cluster.settings, cluster.model) as (_, client):
        repeated = await enroll(client, {**data, "job_ids": JOBS[::-1]})
        assert repeated["id"] == group["id"] and repeated["status"] == "delivered"
        requests = (await client.get(f"/sessions/{project['lead_id']}/chat-requests")).json()
        assert len(requests["requests"]) == len(cluster.prompts) == 1


async def test_user_reopens_during_collection_without_losing_wake_receipt(cluster: Cluster) -> None:
    """The desktop stops polling /monitor as soon as a user opens its window."""
    async with launched(cluster.settings, cluster.model) as (_, client):
        _, data = await enable(client)
        await enroll(client, data)
    cluster.states = dict.fromkeys(JOBS, "COMPLETED")
    cluster.observe()
    cluster.block.clear()
    keys = {item["key"] for item in cluster.manifest()}
    nonce = cluster.request(sorted(keys))
    wake = DesktopWake.admit(cluster.settings)
    assert wake
    receipt = cluster.folder / "wake-ack.json"
    async with launched(cluster.settings, cluster.model, wake) as (app, client):
        await wait_for(client, ENDPOINT, lambda _: bool(cluster.fetched))
        assert (await client.get("/__desktop/monitor")).text == "busy"
        assert (await client.get("/__desktop/start")).status_code == 303
        assert not wake.background
        await app.state.continuation.refresh()
        assert not receipt.exists()
        cluster.block.set()
        await wait_for_report(client)
        await app.state.continuation.refresh()
        assert receipt.exists()
        ack = json.loads(receipt.read_text())
        assert ack["nonce"] == nonce and set(ack["keys"]) == keys
        assert len(cluster.prompts) == 1
        await app.state.continuation.refresh()
        assert json.loads(receipt.read_text()) == ack
        assert (await client.get("/__desktop/monitor")).text == "foreground"


async def test_lead_chooses_when_and_how_to_report_via_chat(cluster: Cluster) -> None:
    future = int(time.time()) + 900
    plan = {
        "host": HOST,
        "job_ids": JOBS,
        "title": "本轮训练",
        "instruction": "先比较独立验证集",
        "report_after": future,
    }
    action = {"action": "plan", "plan": plan}

    def decide(request: httpx.Request) -> httpx.Response:
        if external_review.get():
            return cluster.model(request)
        data = json.loads(request.content)
        assert "project_milestone" in {tool["function"]["name"] for tool in data["tools"]}
        if data["messages"][-1]["role"] == "user":
            return reply("", ("project_milestone", action))
        return reply("已安排汇报")

    async with launched(cluster.settings, decide) as (app, client):
        project, _ = await enable(client, collect=False)

        async def send() -> dict:
            response = await client.post(
                "/chat", json={"session_id": project["lead_id"], "message": "安排汇报"}
            )
            assert response.status_code == 200, response.text
            call = response.json()["tool_calls"][0]
            assert call["success"], call
            return call["result"]

        group = await send()
        assert group["origin"] == "lead" and group["report_after"] == future
        assert {row["batch_attempt"] for row in cluster.manifest()} == {0}
        action.clear()
        action["action"] = "list"
        view = await send()
        assert not view["available"] and view["milestones"][0]["id"] == group["id"]
        action.update(action="revise", batch_id=group["id"], plan={**plan, "report_after": 0})
        assert (await send())["report_after"] == 0
        assert {row["batch_attempt"] for row in cluster.manifest()} == {1}
        cluster.states = dict.fromkeys(JOBS, "COMPLETED")
        cluster.observe()
        await app.state.continuation.refresh()
        await wait_for_report(client)
        assert len(cluster.prompts) == 1 and not cluster.fetched
        assert "先比较独立验证集" in cluster.prompts[0]


async def test_legacy_codex_lead_can_plan_on_resume_only(cluster: Cluster, tmp_path: Path) -> None:
    thread = str(uuid4())
    record = tmp_path / "sessions/2026/12/29" / f"rollout-example-{thread}.jsonl"
    record.parent.mkdir(parents=True)
    header = {"type": "session_meta", "payload": {"id": thread, "dynamic_tools": []}}
    record.write_text(json.dumps(header) + "\n")
    rpc = CodexTransport("not-invoked")
    rpc.codex_home = tmp_path
    async with launched(cluster.settings, cluster.model) as (app, client):
        project, plan = await enable(client, collect=False)
        lead = project["lead_id"]
        plan.pop("project_id")
        registry = app.state.agent.registry

        async def invoke(name: str, arguments: dict) -> dict:
            message = {
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            }
            # Use the same isolated stdio client and transport that Codex starts.
            process = await asyncio.create_subprocess_exec(
                descriptor["command"], *descriptor["args"], env={**os.environ, **env},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            )
            response, _ = await process.communicate(json.dumps(message).encode() + b"\n")
            assert process.returncode == 0
            return json.loads(response)["result"]

        async with session_project(app.state.store, lead, None, True):
            scope = current_project.get()
            assert scope and scope.reporting
            for blocked in (
                replace(scope, generated=True),
                replace(scope, local=False),
                replace(scope, reporting=False),
                replace(scope, role="worker"),
            ):
                token = current_project.set(blocked)
                try:
                    async with resumed_planner(registry, rpc, thread, lead, "run") as config:
                        assert not config
                finally:
                    current_project.reset(token)
            token = external_review.set(True)
            try:
                async with resumed_planner(registry, rpc, thread, lead, "run") as config:
                    assert not config
            finally:
                external_review.reset(token)
            async with resumed_planner(registry, rpc, thread, lead, "run") as config:
                assert len(config) == 1
                descriptor = next(iter(config.values()))
                assert descriptor["enabled_tools"] == ["project_milestone"]
                env = descriptor["env"]
                endpoint = "CHEM_MCP_PORT" if os.name == "nt" else "CHEM_MCP_SOCKET"
                assert set(env) == {endpoint, "CHEM_MCP_TOKEN"}
                assert (await invoke("project_delegate", {}))["isError"]
                assert (await invoke("project_milestone", {"project_id": lead}))["isError"]
                action = {"action": "plan", "plan": plan}
                reply = await invoke("project_milestone", action)
                assert not reply["isError"]
                batch = json.loads(reply["content"][0]["text"])
                assert batch["origin"] == "lead" and batch["job_ids"] == JOBS
            if os.name == "nt":
                with pytest.raises(OSError):
                    await asyncio.open_connection("127.0.0.1", int(env[endpoint]))
            else:
                assert not await asyncio.to_thread(Path(env[endpoint]).exists)
            assert record.read_text() == json.dumps(header) + "\n"
            header["payload"]["dynamic_tools"].append({"name": "project_milestone"})
            record.write_text(json.dumps(header) + "\n")
            async with resumed_planner(registry, rpc, thread, lead, "run") as config:
                assert not config
        assert not cluster.prompts


async def test_stale_identity_and_retry_do_not_duplicate_turns(cluster: Cluster) -> None:
    async with launched(cluster.settings, cluster.model) as (app, client):
        _, data = await enable(client)
        group = await enroll(client, data)
        cluster.states = dict.fromkeys(JOBS, "COMPLETED")
        cluster.changed_host = True
        cluster.observe()
        await app.state.continuation.refresh()
        await app.state.continuation.batches.task
        assert not cluster.prompts and not cluster.fetched
        async with app.state.store.lock:
            row = await app.state.store._one(
                "SELECT failures,next_retry FROM continuation_batches WHERE id=?", (group["id"],)
            )
            assert row["failures"] == 1 and row["next_retry"] > time.time()


@pytest.mark.parametrize("collect", [False, True])
async def test_failed_model_only_retries_on_request_and_reuses_evidence(
    cluster: Cluster, collect: bool
) -> None:
    cluster.states = dict.fromkeys(JOBS, "COMPLETED")
    cluster.observe()
    calls = []

    def service(request: httpx.Request) -> httpx.Response:
        calls.append(content(json.loads(request.content)))
        if len(calls) == 1:
            return httpx.Response(400, json={"error": {"message": "invalid model"}})
        return cluster.model(request)

    async with launched(cluster.settings, service) as (app, client):
        project, data = await enable(client, collect=collect)
        group = await enroll(client, data)
        page = await wait_for_report(client, "failed")
        failed = page["batches"][0]
        assert failed["report_id"] and failed["progress_id"] and not cluster.prompts
        for _ in range(3):
            await app.state.continuation.refresh()
        assert len(calls) == 1
        response = await client.post(
            f"{SCHEDULE}/{group['id']}/retry", json={"project_id": project["id"]}
        )
        assert response.status_code == 200, response.text
        view = await wait_for_report(client)
        complete = view["batches"][0]
        assert complete["report_id"] == failed["report_id"]
        assert complete["request_id"] != failed["request_id"]
        assert len(calls) == 2 and len(cluster.prompts) == 1
        assert len(cluster.fetched) == (3 if collect else 0)
        async with app.state.store.lock:
            rows = await app.state.store._one(
                "SELECT count(distinct id),max(revision) "
                "FROM project_space_notes WHERE kind='report'"
            )
            assert tuple(rows) == (1, 2)


async def test_worker_waits_for_human_and_keeps_long_transfer_alive(
    cluster: Cluster, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with launched(cluster.settings, cluster.model) as (_, client):
        project, data = await enable(client)
        await enroll(client, data)
    cluster.states = dict.fromkeys(JOBS, "COMPLETED")
    cluster.observe()
    cluster.block.clear()
    nonce = cluster.request([e["key"] for e in cluster.manifest()])
    wake = DesktopWake.admit(cluster.settings)
    assert wake
    async with launched(cluster.settings, cluster.model, wake) as (app, client):
        await wait_for(client, ENDPOINT, lambda _: bool(cluster.fetched))
        monkeypatch.setattr("chemistry_agent.monitoring.desktop_wake.VERIFY_SECONDS", 0)
        assert (await client.get("/__desktop/monitor")).text == "busy"
        assert json.loads((cluster.folder / "wake-busy.json").read_text())["nonce"] == nonce
        assert not (cluster.folder / "wake-ack.json").exists()
        lead = project["lead_id"]
        approval = asyncio.create_task(
            app.state.agent_backends.approvals.ask(lead, str(uuid4()), {"title": "研究决策"})
        )
        url = f"/api/agents/sessions/{lead}/approvals"
        try:
            prompt = (await wait_for(client, url, lambda v: bool(v["items"])))["items"][0]
            cluster.block.set()
            await app.state.continuation.batches.task
            assert (await client.get("/__desktop/monitor")).text == "approval"
            assert not cluster.prompts and not approval.done()
            assert not (cluster.folder / "wake-ack.json").exists()
            (
                await client.post(f"{url}/{prompt['id']}", json={"approved": False})
            ).raise_for_status()
            assert not await approval
            await wait_for_report(client)
            assert len(cluster.prompts) == 1
        finally:
            approval.cancel()
            await asyncio.gather(approval, return_exceptions=True)


async def test_late_cancellation_stops_collection_without_leaking_publication(
    cluster: Cluster,
) -> None:
    cluster.states = dict.fromkeys(JOBS, "COMPLETED")
    cluster.observe()
    cluster.block.clear()
    async with launched(cluster.settings, cluster.model) as (app, client):
        project, data = await enable(client)
        group = await enroll(client, data)
        await wait_for(client, ENDPOINT, lambda view: bool(cluster.fetched))
        response = await client.post(
            f"{SCHEDULE}/{group['id']}/cancel", json={"project_id": project["id"]}
        )
        assert response.json()["batch"]["status"] == "cancelled"
        cluster.block.set()
        await app.state.continuation.batches.task
        assert not cluster.prompts
        assert not cluster.manifest()
        async with app.state.store.lock:
            assert not await app.state.store._one("SELECT 1 FROM result_materials")
        assert not await asyncio.to_thread(
            lambda: list(Path(app.state.store.attachment_dir).glob("*"))
        )


async def test_atomic_enrollment_pause_time_and_legacy_helper(cluster: Cluster) -> None:
    cluster.observe(modern=False)
    async with launched(cluster.settings, cluster.model) as (app, client):
        project, data = await enable(client)
        for invalid in ([JOBS[0]] * 2, ["501", JOBS[0]], ["*1", "41"]):
            assert (
                await client.post(SCHEDULE, json={**data, "job_ids": invalid})
            ).status_code == 422
        assert (
            await client.post(SCHEDULE, json={**data, "job_ids": JOBS + ["900"]})
        ).status_code == 409
        assert not (await client.get(ENDPOINT)).json()["batches"]
        report_after = int(time.time()) + 300
        group = await enroll(client, {**data, "report_after": report_after})
        assert not cluster.manifest()
        assert (await client.post(SCHEDULE, json={**data, "job_ids": JOBS[1:]})).status_code == 409
        cluster.states = dict.fromkeys(JOBS, "COMPLETED")
        cluster.observe()
        await app.state.continuation.refresh()
        assert {row["report_after"] for row in cluster.manifest()} == {report_after}
        cluster.request([row["key"] for row in cluster.manifest()])
        assert not DesktopWake.admit(cluster.settings)
        assert not cluster.prompts and not cluster.fetched
        other = await create(client, name="其他项目")
        assert (
            await client.post(f"{SCHEDULE}/{group['id']}/cancel", json={"project_id": other["id"]})
        ).status_code == 404
        assert (
            await client.post(
                f"{SCHEDULE}/{group['id']}/cancel", json={"project_id": project["id"]}
            )
        ).status_code == 200
        await enroll(client, data)
        await wait_for_report(client)
        assert len(cluster.prompts) == 1
