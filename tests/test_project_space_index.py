"""Read-only project records in temporary SQLite and private attachment directories."""

import asyncio
import json
import os
from collections.abc import Callable
from datetime import datetime
from threading import Event
from uuid import uuid4

import pytest
from starlette.datastructures import State
from test_project_lead import create, reply, workspace
from test_project_library import _attach, _project
from test_project_library import library as library
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.core.errors import AgentError
from chemistry_agent.core.schemas import ContextUsage, TokenUsage
from chemistry_agent.monitoring import continuation_index
from chemistry_agent.projects import space_index as space
from chemistry_agent.projects.records import add_member


@pytest.mark.parametrize(
    ("kind", "names"),
    [
        (
            "structure",
            ["Fe.xyz", "MOVIE.xyz.gz", "POSCAR", "CONTCAR.new", "adsorption.cif", "run.traj"],
        ),
        ("image", ["loss.PNG", "figure.svg", "spectrum.tiff"]),
        ("report", ["论文.pdf", "README.md", "阶段报告.docx", "report.txt"]),
        ("data", ["training.csv", "OUTCAR", "log.lammps", "vasprun.xml", "sample.npz"]),
        ("document", ["INCAR", "readme.txt", "workflow.py"]),
        ("other", ["unanalyzed.bin", "folder.zip"]),
    ],
)
def test_chemistry_kinds(kind: str, names: list[str]) -> None:
    assert all(space.file_kind(name) == kind for name in names)


async def test_versions_legacy_input_and_current_producer_membership(
    library: State, monkeypatch: pytest.MonkeyPatch
) -> None:
    lead, worker = await _project(library)
    other, _ = await _project(library)
    store, files = library.store, library.workspace_files
    async with store.transaction():
        chat = await add_member(store, lead.project_id, None, "旧对话")
    folder = files.workspace(chat)
    folder.mkdir(parents=True)
    output = folder / "CONTCAR"
    output.write_text("first")
    first = (await files.publish(chat, ["CONTCAR"]))["files"][0]
    output.write_text("updated")
    last = (await files.publish(chat, ["CONTCAR"]))["files"][0]
    output.unlink()
    legacy = await _attach(library, lead, "raw.csv", b"csv", on_disk=False)
    async with store.transaction():
        await store.db.execute("DELETE FROM session_files WHERE file_id=?", (legacy,))
        await store.db.execute(
            "INSERT INTO session_files VALUES(?,?)", (worker.session_id, last["id"])
        )
        await store.db.execute(
            "INSERT INTO chat_requests(id,session_id,body,status,created_at) "
            "VALUES(?,?,?,'completed','2026-12-25T08:00:00+00:00')",
            (str(uuid4()), lead.session_id, json.dumps({"file_ids": [legacy, last["id"]]})),
        )
    before = store.db.total_changes
    page = await space.project_index(library, lead.project_id, None)
    assert before == store.db.total_changes
    assert not page["truncated"]
    assert {r["role"] for r in page["sessions"]} == {"lead", "worker", "chat"}
    assert page["sessions"][0]["id"] == lead.session_id
    assert page["project"]["goal"] == "Review"
    versions = [i for i in page["items"] if i["source"] == "output"]
    assert [i["version"] for i in versions] == [2, 1]
    assert {i["versions"] for i in versions} == {2} and len({i["group"] for i in versions}) == 1
    assert {i["session_id"] for i in versions} == {chat}
    assert len(page["items"]) == 3
    assert all(datetime.fromisoformat(i["at"]) for i in page["items"])
    result = await space.project_file(library, lead.project_id, None, legacy)
    assert not result["on_disk"] and result["source"] == "input"
    assert result["session_id"] == lead.session_id
    monkeypatch.setattr(space, "MAX_FILES", 1)
    limited = await space.project_index(library, lead.project_id, None)
    assert limited["truncated"] and limited["items"][0]["file_id"] == last["id"]
    old = await space.project_file(library, lead.project_id, None, first["id"])
    assert old["source"] == "output" and old["sha256"] == first["sha256"]
    assert await space.project_file(library, other.project_id, None, last["id"]) is None
    async with store.transaction():
        await store.db.execute(
            "UPDATE project_sessions SET project_id=? WHERE session_id=?", (other.project_id, chat)
        )
    assert not await space.project_file(library, lead.project_id, None, last["id"])
    assert (await space.project_file(library, other.project_id, None, last["id"]))[
        "session_id"
    ] == chat
    page = await space.project_index(library, lead.project_id, None)
    assert [i["file_id"] for i in page["items"]] == [legacy]
    assert chat not in json.dumps(page)


async def test_owner_exclusions_and_unsafe_attachments_never_reappear(library: State) -> None:
    alice, _ = await _project(library, "alice")
    bob, _ = await _project(library, "bob")
    store = library.store
    foreign = await _attach(library, bob, "foreign.png", b"png")
    hidden = await _attach(library, alice, "withdrawn.csv", b"no")
    async with store.transaction():
        await store.db.execute("INSERT INTO session_files VALUES(?,?)", (alice.session_id, foreign))
        await store.db.execute(
            "INSERT INTO workspace_output_exclusions VALUES(?,'hidden')", (hidden,)
        )
    denied = [foreign, hidden]
    for name in ("auth.json", ".private", "config.json", "ArChiVe", "id_rsa", "credentials.json"):
        denied.append(await _attach(library, alice, name, b"private"))
    for kind in ("symlink", "hardlink", "truncated"):
        key = await _attach(library, alice, f"{kind}.txt", b"secret")
        path = store.attachment_dir / key
        if kind == "symlink":
            path.unlink()
            path.symlink_to(store.attachment_dir / foreign)
        elif kind == "hardlink":
            os.link(path, path.with_suffix(".extra"))
        else:
            path.write_bytes(b"x")
        denied.append(key)
    allowed = await _attach(library, alice, "model.csv", b"1")
    with pytest.raises(AgentError) as error:
        await space.project_index(library, alice.project_id, "bob")
    assert error.value.status_code == 404
    assert await space.project_file(library, alice.project_id, "bob", allowed) is None
    page = await space.project_index(library, alice.project_id, "alice")
    assert [row["file_id"] for row in page["items"]] == [allowed]
    for identifier in [*denied, "../not-a-file", str(uuid4())]:
        assert not await space.project_file(library, alice.project_id, "alice", identifier)


async def test_public_results_and_report_bodies_are_distinct_from_noise(library: State) -> None:
    lead, worker = await _project(library)
    store = library.store
    async with store.transaction():
        old = await add_member(store, lead.project_id, None, "原讨论")
    runs = {}
    for session, answer in (
        (lead.session_id, "<think>内部思考</think>500 K 条件下得到 12 组记录。"),
        (worker.session_id, "自由原子最大力为 0.024 eV/Å。"),
    ):
        run, _ = await store.begin_run(session)
        await store.complete_run(
            session,
            run,
            [{"role": "assistant", "reasoning_content": "内部思考", "content": answer}],
            answer,
            [],
            TokenUsage(),
        )
        runs[session] = run
    diagnostic, _ = await store.begin_run(worker.session_id)
    await store.complete_run(
        worker.session_id,
        diagnostic,
        [{"role": "assistant", "content": "隐私内容为内部自动诊断"}],
        "隐私内容为内部自动诊断",
        [],
        TokenUsage(),
        context=ContextUsage(automation_event="diagnosis"),
    )
    snippets = [
        {"role": "user", "content": "隐私内容"},
        {"role": "system", "content": "隐私内容"},
        {"role": "assistant", "channel": "analysis", "content": "隐私内容"},
        {"role": "assistant", "tool_calls": [{}], "content": "隐私内容"},
        {"role": "assistant", "content": "⚠ API error (attempt 8): No capacity available"},
        {"role": "assistant", "content": "收到，中文对话正常。你想测试哪项功能？"},
        {"role": "assistant", "content": "<analysis>隐私内容"},
        {"role": "assistant", "content": "历史数据有效，共 13 步。"},
    ]
    async with store.transaction():
        await store.db.executemany(
            "INSERT INTO messages(session_id,payload) VALUES(?,?)",
            [(old, json.dumps(value)) for value in snippets] + [(old, "invalid-json")],
        )
    await store.append_task_report(lead.session_id, "internal-notice", "隐私内容")
    page = await space.project_index(library, lead.project_id, None)
    assert len(page["items"]) == 3
    data = json.dumps(page, ensure_ascii=False)
    assert "隐私" not in data and "内部思考" not in data and "API error" not in data
    items = {item["session_id"]: item for item in page["items"]}
    assert items[old]["source"] == "message" and "13 步" in items[old]["body"]
    assert items[lead.session_id]["body"].startswith("500 K")
    assert items[worker.session_id]["source"] == "report"
    assert "0.024 eV/Å" in items[worker.session_id]["body"]
    for session, run in runs.items():
        assert items[session]["run_id"] == run
    async with store.transaction():
        await store.db.executemany(
            "INSERT INTO messages(session_id,payload) VALUES(?,?)",
            [
                (old, json.dumps({"role": "assistant", "content": f"第 {i} 条进展"}))
                for i in range(9)
            ],
        )
    page = await space.project_index(library, lead.project_id, None)
    assert page["truncated"]
    assert [r["body"] for r in page["items"] if r["session_id"] == old] == [
        f"第 {n} 条进展" for n in range(8, 4, -1)
    ]


async def test_analysis_artifacts_and_science_use_only_the_published_manifest(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(
        automation_enabled=True, research_memory_enabled=False, slurm_history_hosts=""
    )
    calls = []
    async with workspace(settings, lambda request: calls.append(request) or reply("unused")) as (
        app,
        client,
    ):
        state = app.state
        await state.continuation.close()
        await state.calculation_chat.plans.close()
        project = await create(client)
        session = project["lead_id"]
        key = str(uuid4())
        root = state.calculation_chat.root / session / "plan_runs" / key / "plot"
        (root / "plots").mkdir(parents=True)
        image = "plots/数值 #1.png"
        (root / image).write_bytes(b"png")
        (root / "unpublished.csv").write_bytes(b"unpublished")
        (root / "result.json").write_text("{}")
        (root / "inputs.json").write_text("private")
        (root / ".hidden.csv").write_text("private")
        (root / "alias.png").symlink_to(root / image)
        (root / "redirect").symlink_to(root / "plots", target_is_directory=True)
        job = {
            "scheduler_job_id": "981",
            "host": "nd2",
            "scheduler_state": "COMPLETED",
            "results": {
                "total_energies": {"energy_extrapolated": -32.1587},
                "run_status": {"electronic_converged": True, "nsw": 20, "ionic_converged": False},
            },
            "summary": {"max_free_force_ev_per_angstrom": 0.0},
            "science": {
                "kind": "neb",
                "step": 15,
                "force": 0.071,
                "target": 0.025,
                "status": "unconverged",
            },
        }
        plan = {
            "id": key,
            "title": "能垒",
            "status": "completed",
            "updated_at": "2026-12-26T12:00:00+00:00",
            "nodes": [
                {"id": "job", "kind": "job"},
                {"id": "plot", "kind": "analysis"},
                {"id": "unknown", "kind": "job"},
            ],
            "runtime": {
                "job": {"status": "completed", "job": job},
                "unknown": {"status": "completed", "job": {"scheduler_state": "COMPLETED"}},
                "plot": {
                    "status": "completed",
                    "outputs": {
                        "files": [
                            image,
                            image,
                            "result.json",
                            "../forbidden",
                            "/absolute",
                            "archive/private.csv",
                            "alias.png",
                            "redirect/数值 #1.png",
                            "inputs.json",
                            ".hidden.csv",
                            "missing.png",
                        ]
                    },
                },
            },
        }
        state.calculation_chat.save(session, "history_plans", key, plan)
        before = state.store.db.total_changes
        page = await space.project_index(state, project["id"], None)
        assert state.store.db.total_changes == before and not calls
        assert all(i["source"] == "plan" for i in page["items"])
        steps = {i["node_id"]: i for i in page["items"] if i["kind"] == "progress"}
        assert "科学收敛未核实" in steps["unknown"]["summary"]
        for fact in (
            "Slurm COMPLETED",
            "-32.1587 eV",
            "0.0 eV/Å",
            "0.071 eV/Å",
            "0.025 eV/Å",
            "电子已收敛",
            "离子未收敛",
            "历史记录",
        ):
            assert fact in steps["job"]["summary"]
        assets = {i["path"]: i for i in page["items"] if "url" in i}
        assert set(assets) == {image, "result.json"}
        assert "%20%231.png?preview=true" in assets[image]["url"]
        assert (await client.get(assets[image]["url"])).content == b"png"
        assert (await client.get(assets[image]["download_url"])).content == b"png"
        assert (await client.get(assets["result.json"]["url"])).content == b"{}"
        endpoint = f"/api/projects/{project['id']}/space"
        response = (await client.get(endpoint)).raise_for_status().json()
        assert response["items"] == page["items"]
        assert not calls


async def test_continuation_keeps_only_scheduler_facts_for_project_members(library: State) -> None:
    lead, worker = await _project(library)
    other, _ = await _project(library)
    store = library.store
    key = str(uuid4())
    async with store.transaction():
        await store.db.execute(
            "INSERT INTO continuation_policies(project_id,lead_id,enabled,paused_until,"
            "on_failure,instruction,revision,updated,since) VALUES(?,?,1,0,1,'private',1,0,0)",
            (lead.project_id, lead.session_id),
        )
        for session in (worker.session_id, other.session_id):
            entry = {
                "key": str(uuid4()),
                "project_id": lead.project_id,
                "session_id": session,
                "host": "nd3",
                "job_id": "42_1",
                "plan_id": key,
                "node_id": "step",
                "title": "private",
                "session_title": "private",
                "source": "plan",
                "generic_job_id": str(uuid4()),
                "submitted": "2026-12-27T13:11:11",
                "alias": "private",
                "name": "private",
                "user": "private",
                "identity": {"private": "private"},
                "state": "COMPLETED",
            }
            await continuation_index.register(store, entry)
            await continuation_index.transition(
                store,
                {**entry, "status": "watching", "detail": ""},
                "delivered",
                "主对话已处理",
                success=True,
            )
    page = await space.project_index(library, lead.project_id, None)
    assert len(page["items"]) == 1
    item = page["items"][0]
    assert item["session_id"] == worker.session_id and item["plan_id"] == key
    assert "Slurm COMPLETED" in item["summary"] and "科学收敛需另行核对" in item["summary"]
    assert "private" not in json.dumps(page)


async def test_exclusion_during_file_checks_wins(
    library: State, monkeypatch: pytest.MonkeyPatch
) -> None:
    lead, _ = await _project(library)
    key = await _attach(library, lead, "result.csv", b"results")
    entered, release = Event(), Event()
    available = space._available

    def inspect(directory, row):
        entered.set()
        assert release.wait(3)
        return available(directory, row)

    monkeypatch.setattr(space, "_available", inspect)
    task = asyncio.create_task(space.project_index(library, lead.project_id, None))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        async with library.store.transaction():
            await library.store.db.execute(
                "INSERT INTO workspace_output_exclusions VALUES(?,'hidden')", (key,)
            )
    finally:
        release.set()
    assert not (await task)["items"]


async def test_plain_project_mixed_chat_activity_preserves_recent_results(
    library: State, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = library.store
    project = str(uuid4())
    monkeypatch.setattr(space, "MAX_REPLIES", 4)
    async with store.transaction():
        await store.db.execute("INSERT INTO projects VALUES(?,NULL,'原项目')", (project,))
        chats = [await add_member(store, project, None, n) for n in ("A", "B", "C")]
        rows = [
            (sid, json.dumps({"role": "assistant", "content": f"第 {i} 次记录"}))
            for sid in chats
            for i in range(50 if sid == chats[-1] else 1)
        ]
        await store.db.executemany("INSERT INTO messages(session_id,payload) VALUES(?,?)", rows)
    page = await space.project_index(library, project, None)
    assert page["project"]["lead_id"] is None and page["truncated"]
    assert {s["role"] for s in page["sessions"]} == {"chat"}
    assert {item["session_id"] for item in page["items"]} == set(chats)
    assert len(page["items"]) == 4


async def test_download_rechecks_current_affiliation_and_snapshot_digest(
    settings_factory: Callable,
) -> None:
    settings = settings_factory(research_memory_enabled=False)
    async with workspace(settings, lambda _: reply("unused")) as (app, client):
        project = await create(client)
        path = f"/api/projects/{project['id']}/space"
        session = (await client.post("/sessions", json={})).json()["id"]
        assign = f"/api/projects/sessions/{session}"
        (await client.put(assign, json={"project_id": project["id"]})).raise_for_status()
        files = app.state.workspace_files
        files.sync_remote = None
        folder = files.workspace(session)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "run.csv").write_bytes(b"v1")
        published = (await files.publish(session, ["run.csv"]))["files"][0]
        index = (await client.get(path)).raise_for_status().json()
        item = next(i for i in index["items"] if i.get("file_id") == published["id"])
        assert (await client.get(item["download_url"])).content == b"v1"
        snapshot = app.state.store.attachment_dir / published["id"]
        snapshot.write_bytes(b"v2")
        assert (await client.get(item["download_url"])).status_code == 409
        snapshot.write_bytes(b"v1")
        (await client.put(assign, json={"project_id": None})).raise_for_status()
        assert (await client.get(item["url"])).status_code == 404
        assert all(i["id"] != item["id"] for i in (await client.get(path)).json()["items"])
