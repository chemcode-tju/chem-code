"""Keep selected models and calculation hosts coherent across user and Agent entry points."""

import json
from collections.abc import Callable
from uuid import uuid4

import httpx
import pytest
from test_project_handoffs import job
from test_project_lead import content, create, reply, start, wait_for, workspace
from test_project_messages import _worker

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.agents.tools import ToolContext
from chemistry_agent.compute.hosts.registry import AgentInstance
from chemistry_agent.compute.plans.authority import repair_target
from chemistry_agent.compute.plans.models import NodeRepair
from chemistry_agent.compute.plans.repair import diagnose, replace_node
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects.locations import require_binding
from chemistry_agent.projects.scope import current_project


async def test_registered_builtin_model_and_explicit_override_survive_resume(
    settings_factory: Callable,
) -> None:
    settings = settings_factory()
    seen = {}

    def model(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen[body["messages"][-1]["content"]] = body["model"]
        return reply("已复核")

    async with workspace(settings, model) as (app, client):
        app.state.agent_backends.hosting.save(
            AgentInstance(id="analyst", name="分析", backend="builtin", model="deepseek-pro")
        )
        project = await create(client)
        first = await start(client, project, instance_id="analyst", task="按实例")
        second = await start(client, project, instance_id="analyst", task="按指定", model="other")
        for worker in [first, second]:
            await wait_for(client, f"/sessions/{worker['id']}", lambda d: "已复核" in content(d))
        assert seen == {"按实例": "deepseek-pro", "按指定": "other"}
    async with workspace(settings, model) as (_, client):
        await start(client, project, thread_id=first["id"], task="继续")
        await wait_for(client, f"/sessions/{first['id']}", lambda d: "继续" in content(d))
        assert seen["继续"] == "deepseek-pro"


async def test_queued_project_target_rejects_legacy_model_switch_until_idle(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        await app.state.project_service.close()
        project = await create(client)
        worker = await start(client, project, model="explicit")
        path = f"/sessions/{worker['id']}/model"
        changed = await client.put(path, json={"model": "other"})
        assert changed.status_code == 409, changed.text
        assert (await client.get(path)).json()["model"] == "explicit"
        stopped = await client.post(
            f"/api/projects/{project['id']}/threads/{worker['id']}/stop",
            json={"request_id": worker["request_id"]},
        )
        assert stopped.status_code == 200
        assert (await client.put(path, json={"model": "other"})).status_code == 200


async def test_builtin_default_and_reselecting_changed_native_agent(
    settings_factory: Callable,
) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        router = app.state.agent_backends
        project = await create(client)
        worker = await _worker(app.state, project)
        native = AgentInstance(
            id="revised", name="原生", backend="codex", executable="/fixture/first"
        )
        router.hosting.save(native)
        path = f"/api/agents/sessions/{worker}"
        choice = {"backend": "codex", "instance_id": native.id, "permission": "user"}
        assert (await client.put(path, json=choice)).status_code == 200
        await router.update_thread(worker, external_thread_id="first-thread")
        native.executable = "/fixture/second"
        router.hosting.save(native)
        initial = BackendSettings.model_validate_json((await router.binding(worker))["config"])
        with pytest.raises(AgentError, match="变更"):
            require_binding(router.hosting, "codex", initial)
        rebound_request = await client.put(path, json={**choice, "refresh_instance": True})
        assert rebound_request.status_code == 200
        rebound = await router.binding(worker)
        config = BackendSettings.model_validate_json(rebound["config"])
        assert config.codex_executable == native.executable
        assert not rebound["external_thread_id"]
        require_binding(router.hosting, "codex", config)


async def test_disabled_implicit_instance_cannot_be_delegated(settings_factory: Callable) -> None:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, client):
        project = await create(client)
        app.state.agent_backends.hosting.save(
            AgentInstance(id="local-builtin", name="本地", backend="builtin", enabled=False)
        )
        response = await client.post(
            f"/api/projects/{project['id']}/threads",
            json={"title": "核对", "task": "不要运行", "request_id": str(uuid4())},
        )
        assert response.status_code == 409, response.text
        assert (await client.get(f"/api/projects/{project['id']}/overview")).json() == project


async def test_manual_drafts_apply_same_explicit_host_and_avoid_scope_leaks(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(automation_enabled=True, ssh_hosts="nd2,nd3")
    async with workspace(settings, lambda _: reply("ok")) as (app, client):
        project = await create(client)
        child = await start(client, project, compute_host="nd3")
        session = child["id"]
        await wait_for(client, f"/sessions/{session}", lambda d: "ok" in content(d))
        path = f"/api/automation/chat/{session}/workflows"
        check = {"id": "check", "kind": "task", "title": "核对"}
        request = {"title": "测试", "goal": "仅保存草稿", "nodes": [check]}
        draft = await client.post(path, json=request)
        assert draft.status_code == 200, draft.text
        load = app.state.calculation_chat.load
        saved = load(session, "plans", draft.json()["id"])
        assert saved["status"] == "draft" and saved["nodes"][0]["execution_host"] == "nd3"
        for bad in (dict(check, execution_host="nd2"), job("label", "nd2")):
            mismatch = await client.post(path, json=dict(request, nodes=[bad]))
            assert mismatch.status_code == 422, mismatch.text
        automatic = await client.post(path, json=dict(request, nodes=[job("fit", gpus=1)]))
        assert automatic.status_code == 200, automatic.text
        saved = load(session, "plans", automatic.json()["id"])
        assert saved["nodes"][0]["job"]["host"] == "nd3"
        assert saved["status"] == "draft"
        other = f"/api/automation/chat/{project['lead_id']}/workflows"
        free = await client.post(other, json=dict(request, nodes=[job("label", "nd2"), check]))
        assert free.status_code == 200, free.text
        saved = load(project["lead_id"], "plans", free.json()["id"])
        assert saved["nodes"][0]["job"]["host"] == "nd2"
        assert not saved["nodes"][1]["execution_host"]


async def test_repair_without_remote_id_cannot_move_an_authorized_job(
    settings_factory: Callable,
) -> None:
    """Failure during staging has no scheduler record to consult, only the original draft."""
    settings = settings_factory(automation_enabled=True, ssh_hosts="nd2,nd3")
    async with workspace(settings, lambda _: reply("unused")) as (app, client):
        project = await create(client)
        session = project["lead_id"]
        path = f"/api/automation/chat/{session}/workflows"
        draft = await client.post(
            path, json={"title": "草稿", "goal": "仅测试", "nodes": [job("label", "nd2")]}
        )
        assert draft.status_code == 200, draft.text
        plans = app.state.calculation_chat.plans
        key = draft.json()["id"]
        sample = plans.chat.load(session, "plans", key)
        sample.update(status="failed", auto_queue="example")
        sample["runtime"]["label"] = {"status": "failed"}
        plans.chat.save(session, "plans", key, sample)
        context = ToolContext(session, str(uuid4()))
        token = repair_target.set((session, key))
        try:
            for invalid in (job("label", "nd3"), job("label", "nd2", gpus=4)):
                repair = NodeRepair(plan_id=key, reason="修复", node=invalid)
                with pytest.raises(AgentError) as error:
                    await replace_node(plans, repair, context)
                assert error.value.code == "repair_resources"
                assert plans.chat.load(session, "plans", key) == sample
        finally:
            repair_target.reset(token)


async def test_diagnosis_reads_current_worker_project_after_restart(
    settings_factory: Callable,
) -> None:
    """A failure is a background turn in the original project, even without a browser."""
    settings = settings_factory(
        automation_enabled=True, ssh_hosts="nd2,nd3", platform_agent_enabled=False
    )
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        if repair_target.get():
            seen.append((current_project.get(), wire))
        return reply("故障证据已核对")

    async with workspace(settings, model) as (_, client):
        project = await create(client, memory="使用修正的桥位构型", instructions="保留原始精度")
        worker = await start(client, project, compute_host="nd2")
        session = worker["id"]
        await wait_for(client, f"/sessions/{session}", lambda d: "故障证据已核对" in content(d))
        draft = await client.post(
            f"/api/automation/chat/{session}/workflows",
            json={"title": "测试", "goal": "不提交", "nodes": [job("calc", "nd2")]},
        )
        assert draft.status_code == 200
        key = draft.json()["id"]
    async with workspace(settings, model) as (app, _):
        plans = app.state.calculation_chat.plans
        # Exercise the adapter directly without enabling scheduler polling.
        await plans.close()
        plans.agent = app.state.agent_backends
        plans.provider = app.state.provider
        sample = plans.chat.load(session, "plans", key)
        sample.update(status="failed", auto_queue="example")
        sample["runtime"]["calc"] = {"status": "failed", "error": "输入不完整"}
        plans.chat.save(session, "plans", key, sample)
        await diagnose(plans, session, key)
        assert current_project.get() is None and repair_target.get() is None
        assert len(seen) == 1, await app.state.store.list_runs(session, 5, 0, None)
        scope, wire = seen[0]
        assert scope and scope.role == "worker" and scope.compute_host == "nd2"
        assert scope.project_id == project["id"]
        assert project["memory"] in content(wire) and project["instructions"] in content(wire)
        tools = {tool["function"]["name"] for tool in wire["tools"]}
        assert "project_overview" in tools and "project_delegate" not in tools
        assert "calculation_plan_repair" in tools
