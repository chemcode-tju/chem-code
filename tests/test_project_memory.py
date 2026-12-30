"""Project memory and history under replays, changes from another window and compaction."""

import json
from collections.abc import Callable

import httpx
import pytest
from test_project_lead import create, reply, workspace

from chemistry_agent.conversations.context import SUMMARY_SYSTEM_PROMPT
from chemistry_agent.core.schemas import TokenUsage


def assert_project_unchanged(before: dict, after: dict) -> None:
    """Only the lead session's activity clock can advance after a chat or compaction."""
    def lead(project: dict) -> dict:
        return next(row for row in project["sessions"] if row["id"] == project["lead_id"])

    previous = lead(before)
    current = lead(after)
    assert current["updated_at"] >= previous["updated_at"]
    expected_sessions = [
        dict(row, updated_at=current["updated_at"]) if row is previous else row
        for row in before["sessions"]
    ]
    assert after == {**before, "sessions": expected_sessions}


async def test_multiline_decision_replayed_after_other_updates_is_one_record(
    settings_factory: Callable,
) -> None:
    decision = "固定底两层\n剩余原子 Fmax < 0.02 eV/Å"
    first = {"text": decision}

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply(
                "",
                ("project_memory", first),
                ("project_memory", {"text": "参考态为同一晶胞"}),
                ("project_memory", first),
            )
        return reply("已更新")

    settings = settings_factory(context_window_tokens=131072)
    async with workspace(settings, model) as (_, client):
        project = await create(client, memory="记录站点")
        turn = {"session_id": project["lead_id"], "message": "记录"}
        path = f"/api/projects/{project['id']}/overview"
        response = await client.post("/chat", json=turn)
        assert response.status_code == 200
        calls = response.json()["tool_calls"]
        assert [c["result"]["updated"] for c in calls] == [True, True, False]
    async with workspace(settings, model) as (_, client):
        repeated = await client.post("/chat", json=turn)
        assert not any(c["result"]["updated"] for c in repeated.json()["tool_calls"])
        final = (await client.get(path)).json()
        assert final["memory"] == f"记录站点\n{decision}\n参考态为同一晶胞"
        assert final["revision"] == project["revision"] + 2


async def test_ambiguous_overlapping_text_cannot_change_scientific_identifier(
    settings_factory: Callable,
) -> None:
    def model(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["messages"][-1]["role"] == "user":
            return reply("", ("project_memory", {"previous": "11", "text": "10"}))
        return reply("请核对")

    async with workspace(settings_factory(), model) as (_, client):
        project = await create(client, memory="Cu(111)")
        response = await client.post(
            "/chat", json={"session_id": project["lead_id"], "message": "复核"}
        )
        result = response.json()["tool_calls"][0]
        assert not result["success"] and result["result"]["error"] == "project_changed"
        current = await client.get(f"/api/projects/{project['id']}/overview")
        assert_project_unchanged(project, current.json())


async def test_context_meter_and_manual_compaction_include_project_reference(
    settings_factory: Callable,
) -> None:
    async with workspace(
        settings_factory(context_window_tokens=131072), lambda _: reply("摘要")
    ) as (_, client):
        project = await create(client)
        path = f"/sessions/{project['lead_id']}/context"
        before = (await client.get(path)).json()
        changed = await client.put(
            f"/api/projects/{project['id']}/overview",
            json={"name": project["name"], "revision": 1, "memory": "键长与单位" * 600},
        )
        assert changed.status_code == 200
        after = (await client.get(path)).json()
        assert after["estimated_input_tokens"] > before["estimated_input_tokens"] + 5000
        compressed = await client.post(f"{path}/compact")
        assert compressed.status_code == 200, compressed.text
        assert compressed.json()["context"]["input_tokens_after"] == after["estimated_input_tokens"]
        current = await client.get(f"/api/projects/{project['id']}/overview")
        assert_project_unchanged(changed.json(), current.json())


async def test_memory_recovery_requires_model_to_see_intervening_edit(
    settings_factory: Callable,
) -> None:
    """A stale invocation must fail, but a model re-reading the edit can continue in this run."""
    observations = []

    async def model(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        brief = json.loads(messages[1]["content"].split("\n", 1)[1])
        observations.append((brief["revision"], brief["memory"]))
        if len(observations) == 1:
            changed = await client.put(
                path,
                json={"name": project["name"], "revision": 1, "memory": "以用户修正的 B 为准"},
            )
            assert changed.status_code == 200
            return reply("", ("project_memory", {"text": "只适用旧构型的结论"}))
        if len(observations) == 2:
            assert json.loads(messages[-1]["content"])["error"] == "project_changed"
            return reply("", ("project_memory", {"text": "B 的单位保留 eV"}))
        return reply("已核对用户更正")

    async with workspace(settings_factory(context_window_tokens=131072), model) as (_, client):
        project = await create(client, memory="构型 A")
        path = f"/api/projects/{project['id']}/overview"
        response = await client.post(
            "/chat", json={"session_id": project["lead_id"], "message": "更新记录"}
        )
        assert response.status_code == 200, response.text
        calls = response.json()["tool_calls"]
        assert [call["success"] for call in calls] == [False, True], calls
        final = (await client.get(path)).json()
        assert observations == [
            (1, "构型 A"),
            (2, "以用户修正的 B 为准"),
            (3, "以用户修正的 B 为准\nB 的单位保留 eV"),
        ]
        assert final["memory"] == observations[-1][1]


async def test_history_search_recovers_visible_corrections_in_order_after_reopen(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(context_window_tokens=131072)
    pages = []

    def model(request: httpx.Request) -> httpx.Response:
        last = json.loads(request.content)["messages"][-1]
        if last["role"] == "user":
            return reply(
                "",
                ("project_overview", {"query": "ENCUT"}),
                ("project_overview", {"query": "ENCUT", "offset": 5}),
            )
        messages = json.loads(request.content)["messages"]
        pages.extend(json.loads(m["content"]) for m in messages if m["role"] == "tool")
        return reply("核对修正记录")

    async with workspace(settings, model) as (app, client):
        project = await create(client)
        lead = project["lead_id"]
        store = app.state.store
        run, _ = await store.begin_run(lead)
        await store.complete_run(
            lead,
            run,
            [
                {
                    "role": "user",
                    "content": "初始 ENCUT 350",
                    "guidance": [f"更正 encut {i} eV" for i in range(400, 406)],
                },
                {"role": "assistant", "content": "收到", "reasoning_content": "ENCUT 999"},
            ],
            "收到",
            [],
            TokenUsage(),
        )
    async with workspace(settings, model) as (_, client):
        sent = await client.post("/chat", json={"session_id": lead, "message": "查之前的更正"})
        assert sent.status_code == 200, sent.text
        assert [page["more"] for page in pages] == [True, False]
        results = [hit for page in pages for hit in page["matches"]]
        assert [hit["excerpt"] for hit in results] == [
            *(f"更正 encut {i} eV" for i in range(405, 399, -1)),
            "初始 ENCUT 350",
        ]
        assert all(hit["role"] == "user" for hit in results)


async def test_after_model_switch_use_resolved_window_for_project_reference(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A smaller model must still see the latest correction and be able to page backward."""
    prompts = []

    def model(request: httpx.Request) -> httpx.Response:
        wire = json.loads(request.content)
        if wire.get("tools"):
            prompts.append(wire["messages"])
        return reply("收到")

    async def small_window() -> int:
        return 24576

    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        monkeypatch.setattr(app.state.provider, "context_window", small_window)
        prompt = "继续"
        for details in ("", "校准样本" * 1200):
            project = await create(
                client,
                memory=details + "最后以修正值 -0.123 eV 为准",
                instructions="以 eV 为单位",
                goal="核查计算结果",
            )
            sent = await client.post(
                "/chat", json={"session_id": project["lead_id"], "message": prompt}
            )
            usage = (await client.get(f"/sessions/{project['lead_id']}/context")).json()
            assert sent.status_code == 200, (
                len(details),
                usage["estimated_input_tokens"],
                usage["input_budget_tokens"],
                sent.text,
            )
            brief = json.loads(prompts[-1][1]["content"].split("\n", 1)[1])
            assert brief["memory"].endswith("最后以修正值 -0.123 eV 为准")
            assert brief["instructions"] == "以 eV 为单位"
            if details:
                assert "project_overview section=memory" in brief["memory"]
            current = await client.get(f"/api/projects/{project['id']}/overview")
            assert_project_unchanged(project, current.json())


async def test_long_lead_recovers_exact_first_turn_after_repeated_compaction_and_restart(
    settings_factory: Callable,
) -> None:
    """Keep an edited reference visible while the exact input survives only in stored history."""
    settings = settings_factory(context_window_tokens=32768)
    original = "原始样本编号 R-CU-019，计算结构编号 8173。"
    goal, instruction = "比较同一覆盖度的构型。", "按输入中的编号追溯。"
    initial, corrected, extra = (
        "用气相 CO 作参考。",
        "采用用户纠正的 CO 参考态 B。",
        "保留结构编号。",
    )
    expected_memory = ""
    compacted = set()
    matches = []
    observed = []
    turn = 0

    def model(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        messages = body["messages"]
        if messages[0]["content"] == SUMMARY_SYSTEM_PROMPT:
            compacted.add(turn)
            return reply("已对比早期数据，编号与参数可回查原对话。")
        if not body.get("tools"):
            return reply("核对 CO 参考态")
        brief = json.loads(messages[1]["content"].split("\n", 1)[1])
        assert brief["instructions"] == instruction
        last = messages[-1]
        if last["role"] == "user":
            observed.append(turn)
            assert brief["memory"] == expected_memory
            if turn == 1:
                return reply("", ("project_memory", {"text": initial, "goal": goal}))
            assert brief["goal"] == goal
            if turn == 85:
                return reply("", ("project_memory", {"text": extra}))
            if turn == 120:
                assert "8173" not in json.dumps(messages)
                return reply("", ("project_overview", {"query": "R-CU-019"}))
        elif turn == 120 and last["role"] == "tool":
            matches.extend(json.loads(last["content"])["matches"])
        return reply(f"已登记第 {turn} 轮合成数据。")

    for _ in range(4):
        async with workspace(settings, model) as (app, client):
            if not turn:
                project = await create(client, goal="", instructions=instruction)
                lead, info = project["lead_id"], f"/api/projects/{project['id']}/overview"
            for _ in range(30):
                turn += 1
                if turn == 61:
                    current = (await client.get(info)).json()
                    update = await client.put(
                        info,
                        json={
                            "name": current["name"],
                            "revision": current["revision"],
                            "memory": corrected,
                        },
                    )
                    assert update.status_code == 200, update.text
                    expected_memory = corrected
                text = f"第 {turn} 轮模拟输出。" + "输入与受力待复核，单位 eV/Å。 " * 20
                if turn == 1:
                    text = original
                if turn == 120:
                    text = "请找出开始时记下的原始样本和计算结构编号。"
                result = await client.post("/chat", json={"session_id": lead, "message": text})
                assert result.status_code == 200, (turn, result.text)
                if turn == 1:
                    expected_memory = initial
                if turn == 85:
                    expected_memory = f"{corrected}\n{extra}"
            state = (await client.get(info)).json()
            assert state["lead_id"] == lead and state["memory"] == expected_memory
            assert (await app.state.store.get_context_memory(lead)).covered_messages > 0
            history = (await client.get(f"/sessions/{lead}")).json()["messages"]
            assert sum(message["role"] == "user" for message in history) == turn
    assert len(compacted) >= 4 and observed == list(range(1, 121))
    assert len(matches) == 1 and original in matches[0]["excerpt"]
