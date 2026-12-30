"""Crash a disposable workbench after tool commit, with another follow-up already queued."""

import asyncio
import json
import multiprocessing
import os
from collections.abc import Callable
from pathlib import Path

import httpx
from test_project_lead import content, create, reply, wait_for, workspace
from test_project_messages import _note, _worker
from test_project_wakeup import _send, _status
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.agents.runtime.checkpoint import current_checkpoint
from chemistry_agent.core.config import Settings
from chemistry_agent.projects.scope import current_project

CRASH_CODE = 74


async def _run_until_checkpoint(settings: Settings, receipt_file: Path) -> None:
    checkpoint_reached = asyncio.Event()

    async def model(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["messages"][-1]["role"] == "user":
            return reply(
                "",
                ("project_memory", {"text": "编号 Cu-781"}),
                ("project_message", {"to_thread_id": worker, "message": "已收到原始输入"}),
            )
        checkpoint_reached.set()
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    async with workspace(settings, model) as (app, client):
        project = await create(client)
        worker = await _worker(app.state, project)
        lead = project["lead_id"]
        url = f"/api/projects/{project['id']}/messages"
        first = {**_note(worker, lead, "复核第一批 R-901"), "wake": True}
        second = {**_note(worker, lead, "复核第二批 R-902"), "wake": True}
        running = await _send(client, url, first)
        await asyncio.wait_for(checkpoint_reached.wait(), 6)
        queued = await _send(client, url, second)
        await _status(client, url, running, "running")
        await _status(client, url, queued, "queued")
        receipts = [url, first, second, running, queued]
        await asyncio.to_thread(receipt_file.write_text, json.dumps(receipts))
        # Simulate a hard stop with WAL committed, before ASGI shutdown or queue cleanup.
        assert multiprocessing.parent_process() is not None
        os._exit(CRASH_CODE)


def _isolated_process(settings: Settings, receipt_file: Path) -> None:
    asyncio.run(_run_until_checkpoint(settings, receipt_file))


def _crash(settings: Settings, receipt_file: Path) -> None:
    child = multiprocessing.get_context("spawn").Process(
        target=_isolated_process, args=(settings, receipt_file)
    )
    child.start()
    try:
        child.join(30)
        assert child.exitcode == CRASH_CODE
    finally:
        if child.is_alive():
            child.kill()
            child.join()
        child.close()


async def test_abrupt_process_loss_after_tools_recovers_order_and_origin_only_once(
    settings_factory: Callable, tmp_path: Path
) -> None:
    settings = settings_factory(context_window_tokens=131072)
    receipt_file = tmp_path / "receipts.json"
    await asyncio.to_thread(_crash, settings, receipt_file)
    url, first, second, running, queued = json.loads(
        await asyncio.to_thread(receipt_file.read_text)
    )
    lead, worker = first["to_thread_id"], first["from_session_id"]
    calls = []

    def resume(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        calls.append(
            (current_checkpoint.get().identifier, current_project.get().role, wire["messages"])
        )
        return reply(f"恢复答复 {len(calls)}")

    async with workspace(settings, resume) as (app, client):
        # Retry both HTTP submissions as if the browser had lost their acknowledgements.
        for payload, original in ((first, running), (second, queued)):
            retried = await _send(client, url, payload)
            assert retried["request_id"] == original["request_id"]
            await _status(client, url, original)
        assert [row[:2] for row in calls] == [
            (running["request_id"], "lead"),
            (queued["request_id"], "lead"),
        ]
        assert calls[0][2][-1]["role"] == "tool"
        first_input = content({"messages": calls[0][2]})
        second_input = content({"messages": calls[1][2]})
        assert first_input.count("R-901") == 1 and "R-902" not in first_input
        assert second_input.count("R-902") == 1 and "恢复答复 1" in second_input
        await app.state.project_service.drain()
        history = await wait_for(client, f"/sessions/{worker}", lambda d: d["messages"])
        assert content(history).count("已收到原始输入") == 1
        saved = (await client.get(f"/sessions/{lead}")).json()
        assert content(saved).count("R-901") == content(saved).count("R-902") == 1
        info = (await client.get(url.removesuffix("/messages") + "/overview")).json()
        assert info["memory"] == "编号 Cu-781" and info["revision"] == 2

    async with workspace(settings, resume) as (app, client):
        await app.state.project_service.drain()
        assert len(calls) == 2
        assert (await client.get(f"/sessions/{lead}")).json() == saved
