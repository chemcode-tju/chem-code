"""Real platform dispatch and isolated mock transports. No cluster login or submission."""

import asyncio
import json
import sys
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import httpx
from test_hosted_agents import ACP_AGENT
from test_hosted_agents import hosted_aliases as hosted_aliases
from test_hosted_agents import ssh_fixture as ssh_fixture
from test_project_lead import content, create, reply, start, wait_for, workspace

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.compute.hosts.registry import AgentInstance


async def test_location_root_and_agent_choice_are_independent(
    settings_factory: Callable, tmp_path: Path, hosted_aliases: None
) -> None:
    settings = settings_factory(ssh_hosts="nd2,nd3")
    rows = []

    def model(request: httpx.Request) -> httpx.Response:
        rows.append(json.loads(request.content))
        return reply("检查完成")

    async with workspace(settings, model) as (app, client):
        router = app.state.agent_backends
        root = tmp_path / "Cu111"
        p = await create(client, directory=str(root), memory="标注后先核对 SCF")
        assert p["host_id"] == "local" and p["directory"] == str(root)
        assert not root.exists()
        assert await router.workspace_directory(p["lead_id"]) == root.resolve()
        first = await start(client, p, model="deepseek-pro", compute_host="nd2")
        subdir = await router.workspace_directory(first["id"])
        assert subdir == root.resolve() / ".chem-code" / "threads" / first["id"]
        url = f"/api/projects/{p['id']}/overview"
        await wait_for(client, url, lambda d: d["threads"][0]["status"] == "completed")
        assert rows[0]["model"] == "deepseek-pro"
        assert '"compute_host": "nd2"' in content(rows[0])
        moved = await client.put(
            url,
            json={
                "revision": p["revision"],
                "name": p["name"],
                "host_id": "nd3",
                "directory": "~/research/cu",
            },
        )
        assert moved.status_code == 200, moved.text
        changed = moved.json()
        assert changed["memory"] == p["memory"] and changed["goal"] == p["goal"]
        assert changed["updated_at"] == p["updated_at"]
        # A local agent cannot treat a remote path as local. Old threads retain their files.
        assert await router.workspace_directory(p["lead_id"]) == router.root / p["lead_id"]
        assert await router.workspace_directory(first["id"]) == subdir
        assert (await router.binding(p["lead_id"]))["backend"] == "builtin"
        second = await start(client, p, instance_id="local-builtin", compute_host="nd3")
        assert await router.workspace_directory(second["id"]) == router.root / second["id"]
        stats = await wait_for(
            client, url, lambda d: all(row["status"] == "completed" for row in d["threads"])
        )
        assert {row["compute_host"] for row in stats["threads"]} == {"nd2", "nd3"}
        assert all(row["host_id"] == "local" for row in stats["threads"])
        assert all(row["instance_id"] == "local-builtin" for row in stats["threads"])
        assert "research/cu" in content(rows[-1])
    async with workspace(settings, model) as (app, client):
        restored = (await client.get(url)).json()
        assert restored["host_id"] == "nd3" and restored["directory"] == "~/research/cu"
        assert restored["threads"] == stats["threads"]


async def test_invalid_location_disabled_agent_and_forged_target_do_not_create_sessions(
    settings_factory: Callable, hosted_aliases: None
) -> None:
    async with workspace(settings_factory(ssh_hosts="nd2,nd3"), lambda _: reply("ok")) as (
        app,
        client,
    ):
        for bad in (
            {"directory": "data"},
            {"directory": "~/../data"},
            {"host_id": "nd4"},
            {"host_id": ".."},
            {"directory": "/tmp/Archive/folder"},
        ):
            response = await client.post(
                "/api/projects", json={"name": "a", "coordinated": True, **bad}
            )
            assert response.status_code in {409, 422}
        assert (await client.get("/api/projects")).json() == []
        hosting = app.state.agent_backends.hosting
        hosting.save(
            AgentInstance(
                id="disabled",
                name="disabled",
                host_id="nd2",
                backend="codex",
                executable="/fixture",
                enabled=False,
            )
        )
        p = await create(client)
        url = f"/api/projects/{p['id']}"
        for bad in (
            {"compute_host": "nd4"},
            {"compute_host": "local"},
            {"instance_id": "disabled"},
            {"instance_id": "missing"},
            {"instance_id": "../path"},
            {"permission": "full"},
            {"model": "x\ny"},
            {"executable": "/bin/sh"},
            {"host_id": "nd2"},
        ):
            response = await client.post(
                f"{url}/threads",
                json={
                    "title": "test",
                    "task": "won't run",
                    "request_id": str(uuid4()),
                    **bad,
                },
            )
            assert response.status_code in {409, 422}, response.text
        assert (await client.get(f"{url}/overview")).json() == p
        assert not app.state.chat_queue.live
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, client=("192.0.2.1", 1)),
            base_url="http://127.0.0.1",
        ) as remote:
            create_remote = await remote.post(
                "/api/projects",
                json={
                    "name": "test",
                    "host_id": "nd2",
                    "directory": "~/research",
                    "coordinated": True,
                },
            )
            assert create_remote.status_code == 403
            task = await remote.post(
                f"{url}/threads",
                json={
                    "title": "test",
                    "task": "deny",
                    "instance_id": "local-codex",
                    "request_id": str(uuid4()),
                },
            )
            assert task.status_code == 403


async def test_change_directory_while_busy_keeps_prior_root_and_accepts_memory(
    settings_factory: Callable, tmp_path: Path
) -> None:
    blocked, release = asyncio.Event(), asyncio.Event()

    async def model(request: httpx.Request) -> httpx.Response:
        blocked.set()
        await release.wait()
        if json.loads(request.content)["messages"][-1]["role"] == "user":
            return reply("", ("project_memory", {"goal": "旧消息", "text": "不要写入"}))
        return reply("已收到新的说明")

    async with workspace(settings_factory(), model) as (app, client):
        p = await create(client)
        url = f"/api/projects/{p['id']}/overview"
        turn = asyncio.create_task(
            client.post("/chat", json={"session_id": p["lead_id"], "message": "核对目标"})
        )
        try:
            await asyncio.wait_for(blocked.wait(), 3)
            base = {"revision": p["revision"], "name": p["name"]}
            assert (
                await client.put(url, json={**base, "directory": str(tmp_path)})
            ).status_code == 409
            explicit = await client.put(
                url, json={**base, "goal": "优先检查标签", "memory": "保留自旋"}
            )
            assert explicit.status_code == 200
        finally:
            release.set()
        answer = await turn
        assert answer.json()["tool_calls"][0]["result"]["error"] == "project_changed"
        final = (await client.get(url)).json()
        assert final["updated_by"] == "user" and final["directory"] == ""
        assert final["goal"] == "优先检查标签" and final["memory"] == "保留自旋"


async def test_remote_codex_and_acp_on_different_hosts_share_lead_and_return(
    settings_factory: Callable, ssh_fixture: tuple[Path, Path]
) -> None:
    """Use a loopback SSH server, Codex app-server mock and real ACP→MCP reverse channel."""
    home, codex = ssh_fixture
    acp = home / "fake-agy"
    acp.write_text(
        f"#!{sys.executable}\n"
        + ACP_AGENT.replace(
            '"lookup_sample","arguments":{"smiles":"CO"}',
            '"project_overview","arguments":{}',
        )
        .replace('assert "CH4O" in response.stdout', 'assert "research" in response.stdout')
        .replace(
            'if method=="session/prompt":',
            'if method=="session/prompt":\n'
            '        text=message["params"]["prompt"][0]["text"]\n'
            '        assert "项目任务线程" in text and "明确区分工具计算值" not in text',
        )
        .replace("远端 MCP CH4O", "MCP 已读项目目录")
    )
    acp.chmod(0o700)
    codex.write_text(
        codex.read_text()
        .replace(
            'result={"thread":{"id":"remote-thread"}}',
            'role=message["params"]["developerInstructions"]\n'
            '        assert "项目任务线程" in role and "明确区分工具计算值" not in role\n'
            '        assert "冻结帧号" not in role\n'
            '        result={"thread":{"id":"remote-thread"}}',
        )
        .replace(
            'if method=="turn/start": result=',
            'if method=="turn/start":\n'
            '        assert "冻结帧号" in message["params"]["input"][0]["text"]\n'
            '        assert "nd3" in message["params"]["input"][0]["text"]\n'
            "        result=",
        )
    )
    captured = []

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply("", ("project_agents", {}))
        data = json.loads(last["content"])
        if "agents" in data:
            captured.append(data)
            return reply(
                "",
                (
                    "project_delegate",
                    {
                        "title": "DFT 标签",
                        "task": "检查帧号",
                        "instance_id": "nd2-codex",
                        "compute_host": "nd3",
                        "model": "remote-model",
                    },
                ),
                (
                    "project_delegate",
                    {
                        "title": "势函数训练",
                        "task": "检查数据划分",
                        "instance_id": "nd3-acp",
                        "compute_host": "nd2",
                    },
                ),
            )
        return reply("已交给两个 Agent 复核")

    settings = settings_factory(ssh_hosts="nd2,nd3", context_window_tokens=131072)
    async with workspace(settings, model) as (app, client):
        router = app.state.agent_backends
        for identifier, host, backend, path in (
            ("nd2-codex", "nd2", "codex", codex),
            ("nd3-acp", "nd3", "antigravity", acp),
        ):
            router.hosting.save(
                AgentInstance(
                    id=identifier,
                    name=identifier,
                    host_id=host,
                    backend=backend,
                    executable=str(path),
                )
            )
        root = home / "research"
        p = await create(client, host_id="nd2", directory=str(root), memory="冻结帧号")
        lead = p["lead_id"]
        resp = await client.post("/chat", json={"session_id": lead, "message": "请两位同事复核"})
        assert resp.status_code == 200, resp.text
        assert len(resp.json()["tool_calls"]) == 3
        assert all(call["success"] for call in resp.json()["tool_calls"])
        assert set(captured[0]["compute_hosts"]) >= {"nd2", "nd3"}
        assert str(home) not in str(captured)
        url = f"/api/projects/{p['id']}/overview"

        async def returned() -> dict:
            async with asyncio.timeout(25):
                while True:
                    detail = (await client.get(url)).json()
                    if all(r["status"] not in {"queued", "running"} for r in detail["threads"]):
                        return detail
                    await asyncio.sleep(0.05)

        rows = {r["backend"]: r for r in (await returned())["threads"]}
        assert len(rows) == 2 and all(row["status"] == "completed" for row in rows.values()), rows
        assert rows["codex"]["host_id"] == "nd2" and rows["codex"]["compute_host"] == "nd3"
        assert rows["codex"]["model"] == "remote-model"
        assert (
            rows["antigravity"]["host_id"] == "nd3" and rows["antigravity"]["compute_host"] == "nd2"
        )
        assert rows["antigravity"]["summary"] == "MCP 已读项目目录"
        assert (
            root / ".chem-code" / "threads" / rows["codex"]["id"] / "remote-result.txt"
        ).is_file()
        for backend, row in rows.items():
            binding = await router.binding(row["id"])
            saved = BackendSettings.model_validate_json(binding["config"])
            assert saved.permission_mode == "user"
            assert saved.codex_sandbox == "workspace-write"
            assert bool(saved.working_directory) == (backend == "codex")
        await wait_for(
            client,
            f"/sessions/{lead}",
            lambda d: "MCP 已读项目目录" in content(d) and "远端执行完成" in content(d),
        )
        original = await router.binding(rows["codex"]["id"])
        again = await start(client, p, thread_id=rows["codex"]["id"], task="再查一次")
        assert again["id"] == rows["codex"]["id"]
        await returned()
        assert (await router.binding(again["id"]))["external_thread_id"] == original[
            "external_thread_id"
        ]
        # Only the selected lead changes. Its workspace follows the project on this host.
        switched = await client.put(
            f"/api/agents/sessions/{lead}",
            json={"backend": "codex", "instance_id": "nd2-codex", "permission": "user"},
        )
        assert switched.status_code == 200, switched.text
        assert switched.json()["directory"] == str(root)
        assert len((await client.get(url)).json()["threads"]) == 2
