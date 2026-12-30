"""Project handoffs operate only on registered attachments and versions in a temporary store."""

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator, Callable
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import ValidationError
from starlette.datastructures import State
from test_project_lead import content, create, reply, wait_for, workspace

from chemistry_agent.agents.adapters.approvals import current_tool_approval
from chemistry_agent.agents.adapters.service import BackendRouter, BackendSettings
from chemistry_agent.agents.provider import FunctionCall, ToolCall
from chemistry_agent.agents.tools import ToolContext, ToolRegistry
from chemistry_agent.compute.hosts.native import current_native, save_history
from chemistry_agent.compute.plans.files import stage_dependencies
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects import library as project_library
from chemistry_agent.projects.dispatch import create_worker, turn_scope
from chemistry_agent.projects.library import LibraryRequest, library_tool
from chemistry_agent.projects.records import add_member, initialize_lead
from chemistry_agent.projects.scope import ProjectScope, current_project
from chemistry_agent.storage.attachments import session_file, text_preview
from chemistry_agent.storage.store import Store
from chemistry_agent.storage.workspace_files import MAX_FILE_BYTES, WorkspaceFiles


async def test_lead_upload_worker_reads_and_reports_back(settings_factory: Callable) -> None:
    """Follow a real HTTP upload beyond the initial text excerpt, using only mocked inference."""
    prefix = b"line\n" * 4500
    tail = "Fmax trace (fixture)\n" + "0.035 " * 150 + "\nCO bridge Fmax = 0.034 eV/Å\n"
    done = asyncio.Event()
    observed = []

    async def model(request: httpx.Request) -> httpx.Response:
        message = json.loads(request.content)["messages"][-1]
        scope = current_project.get()
        if scope.role == "lead":
            if message["role"] == "user":
                return reply("", ("project_delegate", {"title": "bridge", "task": "查阅日志尾部"}))
            return reply("已分派")
        if message["role"] == "user":
            return reply("", ("project_library", {"query": "OUTCAR"}))
        result = json.loads(message["content"])
        observed.append(result)
        if "files" in result:
            return reply(
                "",
                (
                    "project_library",
                    {"action": "read", "file_id": result["files"][0]["id"], "offset": len(prefix)},
                ),
            )
        done.set()
        return reply(result["text"].splitlines()[-1])

    # The synthetic test tokenizer counts bytes including HTTP-escaped line breaks.
    async with workspace(settings_factory(context_window_tokens=131072), model) as (app, client):
        project = await create(client)
        lead = project["lead_id"]
        upload = await client.post(
            "/api/files", headers={"x-file-name": "OUTCAR"}, content=prefix + tail.encode()
        )
        assert upload.status_code == 201
        identifier = upload.json()["id"]
        response = await client.post(
            "/chat",
            json={"message": "复核已有结构优化结果", "file_ids": [identifier], "session_id": lead},
        )
        assert response.status_code == 200, response.text
        worker = response.json()["tool_calls"][0]["result"]["id"]
        broker = app.state.agent_backends.approvals
        async with asyncio.timeout(5):
            while not done.is_set():
                for approval in await broker.list_pending(worker):
                    assert approval["title"].endswith("project_library")
                    await broker.resolve(worker, approval["id"], True)
                await asyncio.sleep(0.01)
        history = await wait_for(
            client, f"/sessions/{lead}", lambda data: tail.splitlines()[-1] in content(data)
        )
        assert observed[0]["files"][0]["session_id"] == lead
        assert observed[1]["id"] == identifier and observed[1]["text"] == tail
        assert history["messages"][-1]["task_event"].startswith(f"project:{worker}:")


@pytest.fixture
async def library(tmp_path: Path) -> AsyncIterator[State]:
    state = State()
    state.store = await Store.open(tmp_path / "library.sqlite3")
    try:
        root = tmp_path / "agent-workspaces"
        state.workspace_files = WorkspaceFiles(state.store, root)
        await state.workspace_files.initialize()
        state.tool = library_tool(lambda: state)
        state.registry = ToolRegistry([state.tool])
        state.agent_backends = BackendRouter(state.store, None, state.registry, root, "")
        await state.agent_backends.initialize()
        yield state
    finally:
        await state.store.close()


async def _project(state: State, owner: str | None = None) -> tuple[ProjectScope, ProjectScope]:
    store = state.store
    project = str(uuid4())
    async with store.transaction():
        if owner:
            await store.db.execute(
                "INSERT OR IGNORE INTO users(id,username,password_hash,created_at) "
                "VALUES(?,?,'fixture',0)",
                (owner, owner),
            )
        await store.db.execute("INSERT INTO projects VALUES(?,?,'Cu(111)')", (project, owner))
        lead = await initialize_lead(store, project, owner, "CO", "Review")
        worker = await create_worker(store, project, owner, lead, "Structures", BackendSettings())
    primary = await turn_scope(store, lead, owner, owner is None, False)
    delegated = await turn_scope(store, worker, owner, owner is None, True)
    assert primary and delegated
    return primary, delegated


async def _attach(
    state: State, scope: ProjectScope, name: str, data: bytes, *, on_disk: bool = True
) -> str:
    store = state.store
    identifier = str(uuid4())
    if on_disk:
        store.attachment_dir.mkdir(exist_ok=True)
        (store.attachment_dir / identifier).write_bytes(data)
    async with store.transaction():
        await store.db.execute(
            "INSERT INTO attachments(id,owner_id,name,size,content,on_disk,excerpt) "
            "VALUES(?,?,?,?,?,?,?)",
            (
                identifier,
                scope.owner_id,
                name,
                len(data),
                b"" if on_disk else data,
                on_disk,
                text_preview(data),
            ),
        )
        await store.db.execute(
            "INSERT INTO session_files VALUES(?,?)", (scope.session_id, identifier)
        )
    return identifier


async def _call(
    state: State,
    scope: ProjectScope,
    action: str = "list",
    **options: object,
) -> dict:
    token = current_project.set(scope)
    try:
        return await state.tool.handler(
            LibraryRequest(action=action, **options), ToolContext(scope.session_id, str(uuid4()))
        )
    finally:
        current_project.reset(token)


@pytest.mark.parametrize("on_disk", [True, False])
async def test_library_utf8_paging_and_explicit_local_copy(library: State, on_disk: bool) -> None:
    lead, worker = await _project(library)
    description = "桥位\nCO ΔE = −0.121 eV\nF = 0.015 eV/Å\n" * 4
    content = description.encode("utf-8-sig")
    identifier = await _attach(library, lead, "桥位.txt", content, on_disk=on_disk)
    result = await _call(library, worker)
    assert result["files"] == [
        {
            "id": identifier,
            "name": "桥位.txt",
            "size": len(content),
            "kind": "attachment",
            "session_id": lead.session_id,
        }
    ]
    offset, chunks = 0, []
    while offset is not None:
        page = await _call(library, worker, "read", file_id=identifier, offset=offset, length=7)
        assert page["next_offset"] is None or offset < page["next_offset"] <= offset + 7
        offset = page["next_offset"]
        chunks.append(page["text"])
    assert "".join(chunks) == description
    workspace = library.workspace_files.workspace(worker.session_id)
    assert not workspace.exists()
    copy = await _call(library, worker, "copy", file_id=identifier)
    path = workspace / copy["relative_path"]
    assert path.read_bytes() == content
    assert copy["sha256"] == hashlib.sha256(content).hexdigest()
    assert library.workspace_files.candidates(worker.session_id) == []
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(library.store, worker.session_id, UUID(identifier))
    path.write_bytes(b"locally edited input")
    with pytest.raises(AgentError, match="不会覆盖"):
        await _call(library, worker, "copy", file_id=identifier)
    assert path.read_bytes() == b"locally edited input"


async def test_library_versions_exclusions_and_legacy_links(library: State) -> None:
    lead, worker = await _project(library)
    store, files = library.store, library.workspace_files
    workspace = files.workspace(worker.session_id)
    workspace.mkdir(parents=True)
    structure = workspace / "CONTCAR"
    structure.write_bytes(b"version 1")
    original = (await files.publish(worker.session_id, ["CONTCAR"], "run-1"))["files"][0]
    structure.write_bytes(b"version 2 updated")
    latest = (await files.publish(worker.session_id, ["CONTCAR"], "run-2"))["files"][0]
    structure.unlink()
    first = await _call(library, lead, query="contcar", limit=1)
    assert first["next_offset"] == 1 and first["files"][0]["id"] == latest["id"]
    assert first["files"][0]["kind"] == "output" and first["files"][0]["run_id"] == "run-2"
    assert str(workspace) not in json.dumps(first)
    second = await _call(library, lead, query="CONTCAR", offset=first["next_offset"])
    assert len(second["files"]) == 1 and second["next_offset"] is None
    original_id = original["id"]
    assert second["files"][0]["sha256"] == original["sha256"]
    assert (await _call(library, lead, "read", file_id=original_id))["text"] == "version 1"
    legacy = await _attach(library, lead, "old.xyz", b"legacy")
    async with store.transaction():
        await store.db.execute("DELETE FROM session_files WHERE file_id=?", (legacy,))
        await store.db.execute(
            "INSERT INTO workspace_output_exclusions VALUES(?,'excluded')", (original_id,)
        )
        await store.db.execute(
            "INSERT INTO chat_requests(id,session_id,body,status,created_at) "
            "VALUES(?,?,?,'completed','fixture')",
            (str(uuid4()), lead.session_id, json.dumps({"file_ids": [legacy, original_id]})),
        )
    listed = await _call(library, worker)
    assert {entry["id"] for entry in listed["files"]} == {legacy, latest["id"]}
    with pytest.raises(AgentError, match="没有此文件"):
        await _call(library, lead, "read", file_id=original_id)


async def test_scope_and_account_are_checked_before_each_operation(library: State) -> None:
    lead, worker = await _project(library, "alice")
    sibling, _ = await _project(library, "alice")
    bob, _ = await _project(library, "bob")
    store = library.store
    async with store.transaction():
        member = await add_member(store, lead.project_id, lead.owner_id, "ordinary chat")
    ordinary = replace(worker, session_id=member)
    private = await _attach(library, lead, "shared.txt", b"shared")
    denied = [
        await _attach(library, scope, "private.txt", b"private")
        for scope in (ordinary, sibling, bob)
    ]
    # A bad attachment link alone cannot grant access to another account.
    async with store.transaction():
        await store.db.execute(
            "INSERT INTO session_files VALUES(?,?)", (lead.session_id, denied[-1])
        )
    assert [row["id"] for row in (await _call(library, worker))["files"]] == [private]
    for identifier in denied:
        for action in ("read", "copy", "link"):
            with pytest.raises(AgentError, match="没有此文件"):
                await _call(library, worker, action, file_id=identifier)
    for invalid in (
        ordinary,
        replace(worker, role="lead"),
        replace(worker, lead_id=sibling.lead_id),
        replace(worker, owner_id="bob"),
        replace(worker, project_id=sibling.project_id),
    ):
        with pytest.raises(AgentError):
            await _call(library, invalid)
    with pytest.raises(AgentError, match="项目资料只对"):
        await library.tool.handler(LibraryRequest(), ToolContext(lead.session_id, "test"))
    token = current_project.set(worker)
    try:
        with pytest.raises(AgentError, match="项目资料只对"):
            await library.tool.handler(LibraryRequest(), ToolContext(lead.session_id, "test"))
    finally:
        current_project.reset(token)
    async with store.transaction():
        await store.db.execute(
            "DELETE FROM project_threads WHERE session_id=?", (worker.session_id,)
        )
    with pytest.raises(AgentError):
        await _call(library, worker, "read", file_id=private)


async def test_untrusted_names_arguments_and_binary_files(library: State) -> None:
    lead, worker = await _project(library)
    for name in ("../OUTCAR", "x\\file", ".env", "Auth.json", "a\nb", "a:b", "a" * 256):
        identifier = await _attach(library, lead, name, b"hidden")
        with pytest.raises(AgentError, match="没有此文件"):
            await _call(library, worker, "copy", file_id=identifier)
    assert not (await _call(library, worker))["files"]
    binary = await _attach(library, lead, "snapshot.traj", b"\x00\xff\x01")
    with pytest.raises(AgentError, match="UTF-8"):
        await _call(library, worker, "read", file_id=binary)
    copy = await _call(library, worker, "copy", file_id=binary)
    assert (
        library.workspace_files.workspace(worker.session_id) / copy["relative_path"]
    ).read_bytes() == b"\x00\xff\x01"
    for request in (
        {"action": "copy"},
        {"action": "link"},
        {"action": "link", "file_id": binary, "offset": 1},
        {"action": "link", "file_id": binary, "session_id": lead.session_id},
        {"action": "read", "file_id": "../file"},
        {"action": "copy", "file_id": binary, "destination": "/tmp"},
        {"action": "read", "file_id": binary, "length": 20001},
        {"limit": 25},
        {"offset": -1},
    ):
        with pytest.raises(ValidationError):
            LibraryRequest.model_validate(request)


@pytest.mark.parametrize("target", ["source", "session", "inputs", "file"])
async def test_reject_symlinks_without_reading_or_writing_through_them(
    library: State,
    tmp_path: Path,
    target: str,
) -> None:
    lead, worker = await _project(library)
    identifier = await _attach(library, lead, "input.xyz", b"IN")
    store = library.store
    workspace = library.workspace_files.workspace(worker.session_id)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    secret = outside / "private"
    secret.write_bytes(b"NO")
    if target == "source":
        path = store.attachment_dir / identifier
        path.unlink()
        path.symlink_to(secret)
        with pytest.raises(AgentError):
            await _call(library, worker, "read", file_id=identifier)
        with pytest.raises(AgentError):
            await _call(library, worker, "link", file_id=identifier)
    else:
        directory = workspace / ".project-inputs"
        path = {"session": workspace, "inputs": directory, "file": directory / identifier}[target]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.symlink_to(outside, target_is_directory=True)
    with pytest.raises(AgentError):
        await _call(library, worker, "copy", file_id=identifier)
    assert list(outside.iterdir()) == [secret] and secret.read_bytes() == b"NO"


async def test_copy_checks_size_checksum_and_destination(library: State) -> None:
    lead, worker = await _project(library)
    files, store = library.workspace_files, library.store
    base = files.workspace(lead.session_id)
    base.mkdir(parents=True)
    (base / "input.xyz").write_bytes(b"abc")
    item = (await files.publish(lead.session_id, ["input.xyz"]))["files"][0]
    identifier = item["id"]
    (store.attachment_dir / identifier).write_bytes(b"xyz")
    with pytest.raises(AgentError, match="校验失败"):
        await _call(library, worker, "read", file_id=identifier)
    with pytest.raises(AgentError, match="校验失败"):
        await _call(library, worker, "copy", file_id=identifier)
    with pytest.raises(AgentError, match="校验失败"):
        await _call(library, worker, "link", file_id=identifier)
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(store, worker.session_id, UUID(identifier))
    destination = files.workspace(worker.session_id) / ".project-inputs" / identifier
    assert not list(destination.iterdir())
    with pytest.raises(AgentError, match="隔离工作目录"):
        await _call(library, replace(worker, local=False), "copy", file_id=identifier)
    for option in ({"host_id": "cluster"}, {"working_directory": str(base)}):
        async with store.transaction():
            await store.db.execute(
                "UPDATE agent_bindings SET config=? WHERE session_id=?",
                (json.dumps(option), worker.session_id),
            )
        with pytest.raises(AgentError, match="隔离工作目录"):
            await _call(library, worker, "copy", file_id=identifier)
    async with store.transaction():
        await store.db.execute(
            "UPDATE attachments SET size=? WHERE id=?", (MAX_FILE_BYTES + 1, identifier)
        )
    with pytest.raises(AgentError, match="没有此文件"):
        await _call(library, worker, "link", file_id=identifier)
    async with store.transaction():
        await store.db.execute(
            "UPDATE workspace_outputs SET size=? WHERE file_id=?", (MAX_FILE_BYTES + 1, identifier)
        )
    for action in ("copy", "link"):
        with pytest.raises(AgentError, match="128 MiB"):
            await _call(library, worker, action, file_id=identifier)


async def test_registry_and_concurrent_copies(library: State) -> None:
    lead, worker = await _project(library)
    identifier = await _attach(library, lead, "POSCAR", b"Cu")
    call = ToolCall(
        id="test",
        type="function",
        function=FunctionCall(
            name="project_library", arguments=json.dumps({"action": "copy", "file_id": identifier})
        ),
    )
    token = current_project.set(worker)
    try:
        results = await asyncio.gather(
            *(
                library.registry.execute(call, ToolContext(worker.session_id, str(uuid4())))
                for _ in range(3)
            )
        )
    finally:
        current_project.reset(token)
    assert sum(result.success for result in results) == 1
    assert all(result.success or result.result["error"] == "library_exists" for result in results)
    workspace = library.workspace_files.workspace(worker.session_id)
    directory = workspace / ".project-inputs" / identifier
    assert list(directory.iterdir()) == [directory / "POSCAR"]
    assert (directory / "POSCAR").read_bytes() == b"Cu"


@pytest.mark.parametrize("on_disk", [True, False])
async def test_complete_long_document_and_invalid_eof(library: State, on_disk: bool) -> None:
    lead, worker = await _project(library)
    text = "".join(f"第 {n} 步 𠮷 ΔE = −0.012 eV\n" for n in range(2400))
    payload = text.encode("utf-8-sig")
    assert len(payload) > 60000
    identifier = await _attach(library, worker, "steps.txt", payload, on_disk=on_disk)
    offset, chunks = 0, []
    while offset is not None:
        page = await _call(library, lead, "read", file_id=identifier, offset=offset)
        assert page["offset"] == offset and len(page["text"].encode()) <= 8192
        assert page["next_offset"] is None or offset < page["next_offset"] <= offset + 8192
        chunks.append(page["text"])
        offset = page["next_offset"]
    assert "".join(chunks) == text
    with pytest.raises(AgentError, match="偏移量超过"):
        await _call(library, lead, "read", file_id=identifier, offset=len(payload) + 1)
    for malformed in (b"\xef", b"\xef\xbb", b"ok\xf0\x90"):
        malformed_id = await _attach(library, worker, "bad.txt", malformed, on_disk=on_disk)
        with pytest.raises(AgentError, match="UTF-8"):
            await _call(library, lead, "read", file_id=malformed_id)


@pytest.mark.parametrize("backend", ["codex", "antigravity"])
async def test_native_temporary_workspace_never_overwrites(
    library: State, tmp_path: Path, backend: str
) -> None:
    lead, worker = await _project(library)
    store, router = library.store, library.agent_backends
    async with store.transaction():
        await store.db.execute(
            "UPDATE agent_bindings SET backend=? WHERE session_id=?", (backend, worker.session_id)
        )
    binding = await router.binding(worker.session_id)
    assert binding["backend"] == backend
    config = BackendSettings.model_validate_json(binding["config"])
    history = [{"role": "user", "content": "fixture"}]
    workspace = await save_history(router, config, worker.session_id, history)
    assert workspace == (tmp_path / "agent-workspaces" / worker.session_id).resolve()
    original = workspace / "POSCAR"
    original.write_bytes(b"worker original")
    existing = await _attach(library, lead, "POSCAR", b"lead version 1")
    reserved = workspace / ".project-inputs" / existing / "POSCAR"
    reserved.parent.mkdir(parents=True)
    reserved.hardlink_to(original)
    with pytest.raises(AgentError, match="不会覆盖"):
        await _call(library, worker, "copy", file_id=existing)
    replacement = await _attach(library, lead, "POSCAR", b"lead version 2")
    copied = await _call(library, worker, "copy", file_id=replacement)
    assert (workspace / copied["relative_path"]).read_bytes() == b"lead version 2"
    assert reserved.read_bytes() == original.read_bytes() == b"worker original"
    assert json.loads((workspace / "platform-history.json").read_text()) == history
    assert list(reserved.parent.iterdir()) == [reserved]
    remote = current_native.set(object())
    try:
        with pytest.raises(AgentError, match="隔离工作目录"):
            await _call(library, worker, "copy", file_id=existing)
    finally:
        current_native.reset(remote)


@pytest.mark.parametrize("on_disk", [True, False])
@pytest.mark.parametrize("host", ["local", "ssh-fixture"])
async def test_link_verified_binary_for_existing_calculation_api(
    library: State, tmp_path: Path, host: str, on_disk: bool
) -> None:
    lead, worker = await _project(library)
    store = library.store
    payload = b"\x00\xff" + bytes(range(256)) * 4150
    identifier = await _attach(library, lead, "restart.bin", payload, on_disk=on_disk)
    digest = hashlib.sha256(payload).hexdigest()
    async with store.transaction():
        await store.db.execute(
            "UPDATE agent_bindings SET config=? WHERE session_id=?",
            (json.dumps({"host_id": host}), worker.session_id),
        )
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(store, worker.session_id, UUID(identifier))
    remote = current_native.set(object() if host != "local" else None)
    try:
        results = await asyncio.gather(
            *(_call(library, worker, "link", file_id=identifier) for _ in range(3))
        )
    finally:
        current_native.reset(remote)
    assert all(result == results[0] for result in results)
    result = results[0]
    assert result["linked"] and result["file_id"] == identifier
    assert result["source_session_id"] == lead.session_id
    assert result["sha256"] == digest and result["size"] == len(payload)
    assert not {"text", "relative_path", "data"} & result.keys()
    assert not library.workspace_files.workspace(worker.session_id).exists()
    async with store.lock:
        assert (await store._one("SELECT count(*) n FROM attachments"))["n"] == 1
        assert (await store._one("SELECT count(*) n FROM session_files"))["n"] == 2
    # Exercise only the existing local staging routine. No scheduler or network.
    directory = tmp_path / "staging"
    directory.mkdir()
    node = {"files": [{"file_id": result["file_id"], "target": "input/restart.bin"}]}
    plans = SimpleNamespace(chat=SimpleNamespace(attachment_store=store))
    manifest = await stage_dependencies(plans, worker.session_id, {}, node, directory)
    assert (directory / "input/restart.bin").read_bytes() == payload
    assert manifest["input/restart.bin"]["sha256"] == digest


async def test_link_only_selected_output_version_and_preserve_origin(library: State) -> None:
    lead, worker = await _project(library)
    store, files = library.store, library.workspace_files
    workspace = files.workspace(worker.session_id)
    workspace.mkdir(parents=True)
    source = workspace / "CONTCAR"
    source.write_bytes(b"version 1")
    version = (await files.publish(worker.session_id, ["CONTCAR"], "run-1"))["files"][0]
    source.write_bytes(b"version 2 updated")
    latest = (await files.publish(worker.session_id, ["CONTCAR"], "run-2"))["files"][0]
    linked = await _call(library, lead, "link", file_id=version["id"])
    assert linked["run_id"] == "run-1" and linked["source_session_id"] == worker.session_id
    assert linked["sha256"] == version["sha256"]
    _, snapshot = await session_file(store, lead.session_id, UUID(linked["file_id"]))
    assert snapshot.read_bytes() == b"version 1"
    async with store.transaction():
        await store.db.execute(
            "INSERT INTO workspace_output_exclusions VALUES(?,'hidden')", (latest["id"],)
        )
    with pytest.raises(AgentError, match="没有此文件"):
        await _call(library, lead, "link", file_id=latest["id"])
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(store, lead.session_id, UUID(latest["id"]))
    raw = await _attach(library, worker, "geometry.xyz", b"Cu")
    await _call(library, lead, "link", file_id=raw)
    assert (await _call(library, lead, query="geometry"))["files"][0][
        "session_id"
    ] == worker.session_id


async def test_link_rechecks_snapshot_after_hashing(
    library: State, monkeypatch: pytest.MonkeyPatch
) -> None:
    lead, worker = await _project(library)
    store = library.store
    identifier = await _attach(library, lead, "restart.bin", b"original")
    original = project_library._fingerprint

    def change_after_hash(*args: object) -> str:
        digest = original(*args)
        replacement = store.attachment_dir / str(uuid4())
        replacement.write_bytes(b"modified")
        replacement.replace(store.attachment_dir / identifier)
        return digest

    monkeypatch.setattr(project_library, "_fingerprint", change_after_hash)
    with pytest.raises(AgentError, match="已变化"):
        await _call(library, worker, "link", file_id=identifier)
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(store, worker.session_id, UUID(identifier))


async def test_link_requires_existing_tool_approval(library: State) -> None:
    lead, worker = await _project(library)
    identifier = await _attach(library, lead, "POSCAR", b"Cu")
    arguments = {"action": "link", "file_id": identifier}
    seen = []

    async def deny(session: str, run: str, payload: dict) -> bool:
        seen.append((session, payload["details"]))
        return False

    call = ToolCall(
        id="request",
        type="function",
        function=FunctionCall(name="project_library", arguments=json.dumps(arguments)),
    )
    token = current_project.set(worker)
    approval = current_tool_approval.set(SimpleNamespace(ask=deny))
    try:
        result = await library.registry.execute(call, ToolContext(worker.session_id, "run"))
    finally:
        current_tool_approval.reset(approval)
        current_project.reset(token)
    assert not result.success and result.result["error"] == "tool_declined"
    assert seen == [(worker.session_id, arguments)]
    with pytest.raises(AgentError, match="没有该附件"):
        await session_file(library.store, worker.session_id, UUID(identifier))
