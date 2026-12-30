"""Handoffs use explicit receipts. No model, scheduler, or cluster network is needed."""

import asyncio
import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
from test_project_lead import content, create, reply, start, wait_for, workspace
from test_project_messages import _note, _worker

from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.plans.files import stage_dependencies
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects.dispatch import turn_scope
from chemistry_agent.projects.messages import Inbox, Message, message_tools
from chemistry_agent.projects.scope import current_project


async def test_acknowledgement_cursor_and_reply_survive_restart(settings_factory: Callable) -> None:
    settings = settings_factory()
    async with workspace(settings, lambda _: reply("unused")) as (app, client):
        project = await create(client)
        source = await _worker(app.state, project, "标注")
        target = await _worker(app.state, project, "训练")
        other = await _worker(app.state, project, "复核")
        url = f"/api/projects/{project['id']}/messages"
        ids = []
        for n in range(5):
            ids.append(
                (await client.post(url, json=_note(source, target, f"批次{n}"))).json()["id"]
            )
        scope = await turn_scope(app.state.store, target, None, True, True)
        assert scope
        token = current_project.set(scope)
        send, inbox = message_tools(lambda: app.state)
        ctx = ToolContext(target, str(uuid4()))
        try:
            first = await inbox.handler(Inbox(limit=2), ctx)
            assert first["next_before_id"] == ids[3]
            await client.post(url, json=_note(other, target, "请再核对训练集顺序"))
            rest = await inbox.handler(Inbox(limit=5, before_id=first["next_before_id"]), ctx)
            assert [row["id"] for row in rest["items"]] == ids[:3][::-1]
            # A mixed valid/invalid acknowledgement must roll back as a unit.
            with pytest.raises(AgentError):
                await inbox.handler(Inbox(acknowledge=[UUID(ids[0]), uuid4()]), ctx)
            with pytest.raises(AgentError):
                await send.handler(
                    Message(to_thread_id=other, message="不匹配", reply_to=ids[3]), ctx
                )
            await inbox.handler(Inbox(acknowledge=[ids[4]]), ctx)
            confirmed = await send.handler(
                Message(to_thread_id=source, message="已核对批次 3", reply_to=ids[3]), ctx
            )
            assert confirmed["reply_to"] == ids[3]
            assert confirmed["source"] == "agent"
        finally:
            current_project.reset(token)
        await app.state.project_service.drain()
        receipts = (await client.get(url, params={"session_id": source})).json()["items"]
        mapping = {r["id"]: r for r in receipts}
        first_ack = mapping[ids[4]]["acknowledged_at"]
        assert first_ack and mapping[ids[3]]["acknowledged_at"]
        assert not mapping[ids[0]]["acknowledged_at"]
        assert sum(bool(r["acknowledged_at"]) for r in receipts) == 2
    async with workspace(settings, lambda _: reply("unused")) as (app, client):
        send, inbox = message_tools(lambda: app.state)
        token = current_project.set(await turn_scope(app.state.store, target, None, True, True))
        try:
            await inbox.handler(Inbox(acknowledge=[ids[4]]), ctx)
        finally:
            current_project.reset(token)
        token = current_project.set(await turn_scope(app.state.store, source, None, True, True))
        try:
            sent = await inbox.handler(Inbox(sent=True), ToolContext(source, "turn"))
            assert sent["items"][0]["acknowledged_at"] == first_ack
        finally:
            current_project.reset(token)
        assert content((await client.get(f"/sessions/{source}")).json()).count("已核对批次 3") == 1


def job(node: str, host: str = "", *, gpus: int = 0) -> dict:
    """Draft-only nodes. A no-op placeholder deliberately cannot run a calculation."""
    return {
        "id": node,
        "kind": "job",
        "title": node,
        "job": {
            "script": "# fixture only\nexit 99",
            "resources": {
                "queue": "example",
                "gpus_per_node": gpus,
                "nodes": 1,
                "ranks_per_node": 2,
            },
            **({"host": host} if host else {}),
        },
    }


async def test_heterogeneous_plan_handoff_checks_bytes_and_dependencies(
    settings_factory: Callable, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A single project can use both hosts. A reported success alone cannot stage data."""
    settings = settings_factory(automation_enabled=True, ssh_hosts="nd2,nd3")
    train = job("train", "nd3", gpus=1)
    train["files"] = [
        {"node": "labels", "path": "labels.extxyz", "target": "train.extxyz", "source": "remote"}
    ]
    label = job("labels", "nd2")
    label["job"]["required_outputs"] = ["labels.extxyz"]
    draft = {"title": "标注后训练", "goal": "核对标签后训练", "nodes": [label, train]}

    def model(request: httpx.Request) -> httpx.Response:
        data = json.loads(request.content)
        if data["messages"][-1]["role"] == "user":
            return reply("", ("calculation_plan_save", draft))
        return reply("草稿已保存，未提交。")

    async with workspace(settings, model) as (app, client):
        p = await create(client, goal="")
        session = p["lead_id"]
        response = await client.post(
            "/chat", json={"session_id": session, "message": "给出跨机草稿"}
        )
        assert response.status_code == 200, response.text
        tool = response.json()["tool_calls"][0]
        assert tool["success"], tool
        plans = app.state.calculation_chat.plans
        plan = plans.chat.load(session, "plans", tool["result"]["id"])
        assert plan["status"] == "draft" and not plan.get("approved_at")
        label, train = plan["nodes"]
        assert train["depends_on"] == ["labels"] and train["job"]["resources"]["gpus_per_node"] == 1
        assert label["job"]["host"] == "nd2" and train["job"]["host"] == "nd3"
        destination = tmp_path / "staging"
        destination.mkdir()
        with pytest.raises(AgentError, match="尚未就绪"):
            await stage_dependencies(plans, session, plan, train, destination, train["job"])
        identifier = str(uuid4())
        mock = {"host": "nd2", "remote_directory": "/test/labels"}
        plans.chat.save(session, "slurm_jobs", identifier, mock)
        monkeypatch.setattr(plans.slurm, "load", lambda s, i: mock)
        data = b"1\nenergy=-0.3\nCu 0 0 0\n"
        correct = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
        received = []

        async def remote(record: dict, operation: str, **options: str) -> dict:
            assert (
                record == mock and operation == "fingerprint" and options["path"] == "labels.extxyz"
            )
            return correct

        async def download(record: dict, name: str, path: Path) -> dict:
            received.append(name)
            payload = data.replace(b"0.3", b"9.3") if len(received) == 1 else data
            await asyncio.to_thread(path.write_bytes, payload)
            return {"sha256": hashlib.sha256(payload).hexdigest(), "size": len(payload)}

        monkeypatch.setattr(plans.slurm, "remote", remote)
        monkeypatch.setattr(plans.slurm, "download", download)
        plan["runtime"]["labels"].update(status="completed", generic_job_id=identifier)
        with pytest.raises(AgentError, match="传输中发生变化"):
            await stage_dependencies(plans, session, plan, train, destination, train["job"])
        assert not (destination / "train.extxyz").exists()
        files = await stage_dependencies(plans, session, plan, train, destination, train["job"])
        assert files["train.extxyz"]["sha256"] == correct["sha256"]
        assert (destination / "train.extxyz").read_bytes() == data
        assert plan["status"] == "draft" and "generic_job_id" not in plan["runtime"]["train"]


async def test_worker_host_propagates_to_plan_and_review_without_auto_grant(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(automation_enabled=True, ssh_hosts="nd2,nd3")
    sent = []

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply(
                "",
                (
                    "calculation_plan_save",
                    {
                        "title": "训练",
                        "goal": "先核对",
                        "nodes": [
                            {"id": "check", "kind": "task", "title": "复核标签"},
                            job("train", gpus=1),
                        ],
                    },
                ),
            )
        sent.append(json.loads(last["content"]))
        return reply("草稿就绪")

    async with workspace(settings, model) as (app, client):
        p = await create(client)
        run = await start(client, p, task="/auto example\n只检查标签", compute_host="nd3")
        broker = app.state.agent_backends.approvals
        async with asyncio.timeout(6):
            while not sent:
                for a in await broker.list_pending(run["id"]):
                    assert a["title"].endswith("calculation_plan_save")
                    check, train = a["details"]["nodes"]
                    assert check["execution_host"] == "nd3" and train["job"]["host"] == "nd3"
                    await broker.resolve(run["id"], a["id"], True)
                await asyncio.sleep(0.02)
        await wait_for(client, f"/sessions/{p['lead_id']}", lambda d: "草稿就绪" in content(d))
        plan = app.state.calculation_chat.plans.records(run["id"])[0]
        assert plan["status"] == "draft"
        assert "auto_queue" not in plan
        assert plan["nodes"][1]["job"]["host"] == "nd3"
