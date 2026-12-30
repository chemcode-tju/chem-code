"""Live brief edits, after-compaction retrieval, peer cycles and scheduled event handoffs."""

import asyncio
import json
from collections.abc import Callable
from uuid import uuid4

import httpx
from test_project_lead import content, create, reply, start, wait_for, workspace
from test_project_messages import _note, _worker

from chemistry_agent.agents.runtime.shell import shell_grant
from chemistry_agent.compute.execution.adapters.chat import ChatAgentAdapter
from chemistry_agent.compute.execution.contracts import Delivery
from chemistry_agent.projects.scope import current_project


async def test_project_prompt_remains_minimal_with_all_workbench_tools(
    settings_factory: Callable,
) -> None:
    payloads = []

    def model(request: httpx.Request) -> httpx.Response:
        payloads.append(json.loads(request.content))
        return reply("已核对")

    settings = settings_factory(
        automation_enabled=True, research_memory_enabled=True, ssh_hosts="nd2,nd3"
    )
    async with workspace(settings, model) as (app, client):
        custom = "请在图中标出参考态"
        project = await create(client, goal="", instructions=custom)
        worker = await _worker(app.state, project)
        for session in (project["lead_id"], worker):
            sent = await client.post("/chat", json={"session_id": session, "message": "检查"})
            assert sent.status_code == 200, sent.text
            wire = payloads[-1]
            system = wire["messages"][0]["content"]
            assert len(system) < 150 and "Chem Code" in system
            assert custom not in system and custom in content(wire)
            for policy in ("CPU", "GPU", "nd2", "nd3", "VASP", "Slurm", "切面", "选机器"):
                assert policy not in system
            tools = {tool["function"]["name"] for tool in wire["tools"]}
            assert {"project_message", "project_files", "calculation_plan_save"} <= tools
            assert ("project_delegate" in tools) == (session == project["lead_id"])


async def test_instructions_empty_by_default_and_independent_of_live_memory(
    settings_factory: Callable,
) -> None:
    prompts = []

    def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        last = wire["messages"][-1]
        prompts.append(content(wire))
        if last["role"] == "user" and last["content"] == "先检查键长":
            return reply(
                "",
                ("project_memory", {"goal": "比较初始键长", "text": "成键阈值待复核"}),
                ("project_memory", {"text": "沿用晶胞 A"}),
            )
        if last["role"] == "user" and last["content"] == "纠正":
            return reply(
                "",
                (
                    "project_memory",
                    {
                        "goal": "仅复核表面层",
                        "previous": "成键阈值待复核",
                        "text": "成键阈值已由用户指定",
                    },
                ),
            )
        if last["role"] == "user" and last["content"] == "忘记":
            return reply("", ("project_memory", {"text": "", "previous": "沿用晶胞 A"}))
        return reply("已记录")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (_, client):
        p = await create(client, goal="")
        assert not any(p[k] for k in ("goal", "instructions", "memory", "updated_at", "updated_by"))
        lead = p["lead_id"]
        path = f"/api/projects/{p['id']}/overview"
        turn = {"session_id": lead}
        version = (await client.get("/api/chat/activity")).json()["version"]
        first = (await client.post("/chat", json={**turn, "message": "先检查键长"})).json()
        assert all(item["success"] for item in first["tool_calls"])
        assert "CPU" not in prompts[0] and "GPU" not in prompts[0] and "nd2" not in prompts[0]
        assert "沿用晶胞 A" in prompts[-1]
        current = (await client.get(path)).json()
        assert current["revision"] == p["revision"] + 2
        assert current["updated_by"] == "lead" and current["updated_at"]
        assert (await client.get("/api/chat/activity")).json()["version"] != version
        name = p["name"]
        instruction = "每次汇报附构型编号。"
        form = {"revision": current["revision"], "name": name, "instructions": instruction}
        updated = (await client.put(path, json=form)).json()
        assert (
            updated["memory"] == current["memory"]
            and updated["updated_at"] == current["updated_at"]
        )
        assert (await client.put(path, json=form)).status_code == 409
        await client.post("/chat", json={**turn, "message": "纠正"})
        await client.post("/chat", json={**turn, "message": "忘记"})
        final = (await client.get(path)).json()
        assert final["goal"] == "仅复核表面层" and final["instructions"] == instruction
        assert final["memory"] == "成键阈值已由用户指定"
        worker = await start(client, p, task="查收")
        await wait_for(client, f"/sessions/{worker['id']}", lambda d: "已记录" in content(d))
        assert instruction in prompts[-1] and final["memory"] in prompts[-1]
        assert "沿用晶胞 A" not in prompts[-1]
        await client.post("/chat", json={"message": "不同会话"})
        assert instruction not in prompts[-1]
    async with workspace(settings, model) as (_, client):
        edit = (
            await client.put(
                path,
                json={
                    "name": name,
                    "revision": final["revision"],
                    "instructions": "",
                    "memory": "由我指定",
                },
            )
        ).json()
        assert edit["updated_by"] == "user" and not edit["instructions"]
        await client.post("/chat", json={**turn, "message": "继续"})
        assert "由我指定" in prompts[-1] and instruction not in prompts[-1]


async def test_old_dialogue_search_only_uses_lead_visible_text(settings_factory: Callable) -> None:
    seen = []

    def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        last = wire["messages"][-1]
        if not wire.get("tools"):
            return reply("早期记录已摘要")
        if last["role"] == "user" and last["content"] == "检索此前的阈值":
            return reply("", ("project_overview", {"query": "ENCUT"}))
        if last["role"] == "tool":
            seen.extend(json.loads(last["content"])["matches"])
        return reply("已保存")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        p = await create(client)
        alt = await create(client)
        for project, value in ((p, "420"), (alt, "900")):
            await client.post(
                "/chat",
                json={"session_id": project["lead_id"], "message": f"最初的 ENCUT 是 {value} eV"},
            )
        store = app.state.store
        async with store.transaction():
            await store.db.execute(
                "INSERT INTO messages(session_id,payload) VALUES(?,?)",
                (
                    p["lead_id"],
                    json.dumps(
                        {
                            "role": "assistant",
                            "content": "元数据",
                            "reasoning_content": "隐藏 ENCUT 999",
                        }
                    ),
                ),
            )
        response = await client.post(
            "/chat", json={"session_id": p["lead_id"], "message": "检索此前的阈值"}
        )
        assert response.status_code == 200, response.text
        assert len(seen) == 1 and "420 eV" in seen[0]["excerpt"]
        assert "900" not in str(seen) and "999" not in str(seen)


async def test_automatic_wake_cycle_delivers_final_note_without_looping(
    settings_factory: Callable,
) -> None:
    receipts, calls = [], []
    both_sent = asyncio.Event()

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        scope = current_project.get()
        if last["role"] == "user":
            calls.append(scope.session_id)
            if len(calls) > 4:
                return reply("异常循环保护")
            return reply(
                "",
                (
                    "project_message",
                    {
                        "to_thread_id": right if scope.session_id == left else left,
                        "message": f"转交 {len(calls)}",
                        "wake": True,
                    },
                ),
            )
        receipts.append(json.loads(last["content"]))
        if len(receipts) == 2:
            both_sent.set()
        return reply("已转交")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        left = await _worker(app.state, project)
        right = await _worker(app.state, project, "拟合")
        url = f"/api/projects/{project['id']}/messages"
        first = await client.post(
            url, json={**_note(project["lead_id"], left, "开始"), "wake": True}
        )
        assert first.status_code == 200
        await wait_for(client, f"/sessions/{left}", lambda d: "转交 2" in content(d))
        await asyncio.wait_for(both_sent.wait(), timeout=4)
        assert calls == [left, right]
        assert any(r["cycle_suppressed"] and not r["wake"] for r in receipts)
        assert "转交 2" in content((await client.get(f"/sessions/{left}")).json())
        # Both tasks and notes remain attributed. The platform did not invent user input.
        history = (await client.get(f"/sessions/{left}")).json()["messages"]
        assert not any(m["role"] == "user" for m in history)


async def test_job_event_returns_to_project_worker_without_inheriting_unrelated_scope(
    settings_factory: Callable,
) -> None:
    calls = []

    def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        names = {tool["function"]["name"] for tool in wire["tools"]}
        scope = current_project.get()
        calls.append((scope, content(wire), names, shell_grant.get()))
        return reply("作业事件已收到，尚未核对收敛。")

    settings = settings_factory(automation_enabled=True, ssh_hosts="nd2,nd3")
    async with workspace(settings, model) as (app, client):
        project = await create(
            client, goal="复核标注", memory="表面层有约束", instructions="附构型编号"
        )
        session = await _worker(app.state, project)
        store = app.state.store
        plans = app.state.calculation_chat.plans
        run, history = await store.begin_run(session)
        plan = {
            "id": str(uuid4()),
            "status": "completed",
            "revision": 2,
            "approved_revision": 2,
            "nodes": [{"id": "label", "kind": "job", "job": {"host": "nd2"}}],
            "runtime": {"label": {"status": "completed"}},
        }
        event = {"id": str(uuid4())}
        payload = {
            "events": [
                {"node_id": "label", "outcome": "completed", "state": {"scheduler_job_id": "123"}}
            ]
        }
        delivery = Delivery(session, plan, event, payload, run, history, None)
        result = await ChatAgentAdapter(plans).handle(delivery)
        await store.complete_run(
            session,
            run,
            result.messages,
            result.answer,
            result.tool_calls,
            result.usage,
            delivery.context,
        )
        await app.state.project_service.drain()
        scope, wire, names, granted = calls[0]
        assert scope.role == "worker" and scope.project_id == project["id"] and granted == "nd2"
        assert "表面层有约束" in wire and "附构型编号" in wire and "123" in wire
        assert "project_message" in names and "project_delegate" not in names
        assert current_project.get() is None and shell_grant.get() is None
        history = (await client.get(f"/sessions/{project['lead_id']}")).json()
        assert content(history).count("尚未核对收敛") == 1
