"""Exercise the filesystem tool against temporary trees and an in-process SSH stand-in."""

import asyncio
import json
import os
import shlex
import sys
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import replace
from io import BufferedReader
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from pydantic import ValidationError
from starlette.datastructures import State
from test_project_lead import reply, workspace
from test_project_library import _project

from chemistry_agent.agents.adapters.approvals import current_tool_approval
from chemistry_agent.agents.provider import FunctionCall, ToolCall
from chemistry_agent.agents.tools import ToolContext, ToolRegistry
from chemistry_agent.core.errors import AgentError
from chemistry_agent.projects import files as project_files
from chemistry_agent.projects.files import ProjectFiles, project_files_tool
from chemistry_agent.projects.records import add_member
from chemistry_agent.projects.scope import ProjectScope, current_project


@pytest.fixture
async def folder(settings_factory: Callable) -> AsyncIterator[State]:
    async with workspace(settings_factory(), lambda _: reply("unused")) as (app, _):
        state = app.state
        state.lead, state.worker = await _project(state)
        state.file_tool = project_files_tool(lambda: state)
        yield state


async def _bind(state: State, root: str, host: str = "local") -> None:
    async with state.store.transaction():
        await state.store.db.execute(
            "UPDATE project_leads SET host_id=?,directory=? WHERE project_id=?",
            (host, root, state.lead.project_id),
        )


async def _call(state: State, scope: ProjectScope, **kwargs: object) -> dict:
    token = current_project.set(scope)
    try:
        return await state.file_tool.handler(
            ProjectFiles(**kwargs), ToolContext(scope.session_id, str(uuid4()))
        )
    finally:
        current_project.reset(token)


async def test_project_root_must_be_a_usable_directory(
    settings_factory: Callable, tmp_path: Path
) -> None:
    root = await asyncio.to_thread(tmp_path.resolve)
    (root / "POSCAR").write_text("Cu")
    (root / "alias").symlink_to(root, target_is_directory=True)
    os.mkfifo(root / "pipe")
    async with workspace(settings_factory(), lambda _: reply("unused")) as (_, client):
        for invalid in (Path("/"), root / "POSCAR/new", root / "pipe", root / "alias/child"):
            response = await client.post(
                "/api/projects",
                json={"name": "Cu", "coordinated": True, "directory": str(invalid)},
            )
            assert response.status_code == 422, invalid
        assert (await client.get("/api/projects")).json() == []
        folder = root / "Cu111/new"
        response = await client.post(
            "/api/projects", json={"name": "Cu", "coordinated": True, "directory": str(folder)}
        )
        assert response.status_code == 201 and not folder.exists()


async def test_default_project_root_is_lead_workspace_not_worker(folder: State) -> None:
    root = folder.agent_backends.root / folder.lead.session_id
    other = folder.agent_backends.root / folder.worker.session_id
    assert not (await _call(folder, folder.worker))["entries"] and not root.exists()
    for target in (root, other):
        target.mkdir(parents=True)
        (target / "POSCAR").write_text(target.name)
    (root / "platform-history.json").write_text("hidden")
    (root / ".chem-code").mkdir()
    for scope in (folder.worker, folder.lead):
        data = await _call(folder, scope)
        assert data["entries"] == [{"name": "POSCAR", "kind": "file", "size": 36}]
        assert str(root) not in json.dumps(data)
        page = await _call(folder, scope, action="read", path="POSCAR")
        assert page["text"] == folder.lead.session_id and page["next_offset"] is None
    assert (other / "POSCAR").read_text() == folder.worker.session_id


async def test_explicit_local_project_bounded_pages(
    folder: State, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = await asyncio.to_thread(tmp_path.resolve)
    monkeypatch.setenv("HOME", str(home))
    root = home / "CO" / "bridge"
    root.mkdir(parents=True)
    await _bind(folder, "~/CO")
    for name in ("INCAR", "CONTCAR", "OUTCAR", "KPOINTS", "POSCAR"):
        (root / name).write_text(name)
    body = ("桥位 ΔE = −0.123 eV\n" * 2400).encode("utf-8-sig")
    (root / "OUTCAR").write_bytes(body)
    assert (await _call(folder, folder.worker))["entries"] == [
        {"name": "bridge", "kind": "directory"}
    ]
    offset, entries = 0, []
    while offset is not None:
        page = await _call(folder, folder.lead, path="bridge", limit=2, offset=offset)
        assert 1 <= len(page["entries"]) <= 2
        entries.extend(page["entries"])
        offset = page["next_offset"]
    assert len(entries) == len({entry["name"] for entry in entries}) == 5
    offset, pages = 0, []
    while offset is not None:
        page = await _call(
            folder, folder.worker, action="read", path="bridge/OUTCAR", offset=offset, length=8191
        )
        pages.append(page["text"])
        assert page["next_offset"] is None or offset < page["next_offset"] <= offset + 8191
        offset = page["next_offset"]
    assert "".join(pages).encode("utf-8-sig") == body
    with pytest.raises(AgentError, match="偏移量"):
        await _call(folder, folder.worker, action="read", path="bridge/INCAR", offset=2000)
    (root / "wave").write_bytes(b"\x00\x01")
    with pytest.raises(AgentError, match="UTF-8"):
        await _call(folder, folder.worker, action="read", path="bridge/wave")
    for invalid in (
        {"action": "write"},
        {"host_id": "other"},
        {"root": "/"},
        {"offset": -1},
        {"length": 16385},
        {"limit": 25},
    ):
        with pytest.raises(ValidationError):
            ProjectFiles.model_validate(invalid)


async def test_paths_never_leave_selected_root(folder: State, tmp_path: Path) -> None:
    base = await asyncio.to_thread(tmp_path.resolve)
    root = base / "project"
    outside = base / "other"
    root.mkdir()
    outside.mkdir()
    source = outside / "input.xyz"
    source.write_text("private")
    (root / "linked").symlink_to(outside, target_is_directory=True)
    (root / "input.xyz").symlink_to(source)
    (root / "alias").hardlink_to(source)
    os.mkfifo(root / "pipe")
    blocked = (
        ".env",
        "id_ed25519",
        "key.pem",
        "credentials.json",
        "config.json",
        "AUTH.json",
        "session.sqlite3",
        "token.txt",
        "authorized_keys",
        "platform-history.json",
    )
    for name in blocked:
        (root / name).write_text("not project input")
    await _bind(folder, str(root))
    assert not (await _call(folder, folder.worker))["entries"]
    for request in (
        *blocked,
        "linked/input.xyz",
        "input.xyz",
        "alias",
        "pipe",
        "../other/input.xyz",
        "a/../input.xyz",
        "~/input.xyz",
        "a\\b",
        "Archive/input.xyz",
        "archive",
        str(source),
    ):
        with pytest.raises(AgentError) as exc:
            await _call(folder, folder.worker, action="read", path=request)
        assert exc.value.status_code == 403
    for base in (str(root / "linked"), str(root / "linked" / "child"), "relative", "~/Archive"):
        await _bind(folder, base)
        with pytest.raises(AgentError):
            await _call(folder, folder.lead)
    assert source.read_text() == "private"


async def test_page_version_is_optional_and_detects_replaced_output(
    folder: State, tmp_path: Path
) -> None:
    root = await asyncio.to_thread((tmp_path / "label").resolve)
    root.mkdir()
    path = root / "OUTCAR"
    path.write_bytes(b"step1\n-1.53 eV\n")
    await _bind(folder, str(root))
    first = await _call(folder, folder.worker, action="read", path=path.name, length=6)
    assert first["text"] == "step1\n" and first["next_offset"] == 6
    request = {"path": path.name, "action": "read", "offset": first["next_offset"]}
    second = await _call(folder, folder.worker, **request, version=first["version"])
    assert second["text"] == "-1.53 eV\n"
    newer = root / "next"
    newer.write_bytes(b"step2\n-1.42 eV\n")
    newer.replace(path)
    with pytest.raises(AgentError) as error:
        await _call(folder, folder.worker, **request, version=first["version"])
    assert error.value.code == "project_changed"
    fresh = await _call(folder, folder.lead, **request)
    assert fresh["text"] == "-1.42 eV\n" and fresh["version"] != first["version"]


async def test_replacing_output_while_open_does_not_return_mixed_result(
    folder: State, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = await asyncio.to_thread((tmp_path / "label").resolve)
    root.mkdir()
    path = root / "OUTCAR"
    fresh = root / "updated"
    path.write_bytes(b"initial")
    fresh.write_bytes(b"changed")
    await _bind(folder, str(root))
    original = os.fdopen

    def replace_after_open(descriptor: int, mode: str) -> BufferedReader:
        reader = original(descriptor, mode)
        fresh.replace(path)
        return reader

    with monkeypatch.context() as active:
        active.setattr(project_files.os, "fdopen", replace_after_open)
        with pytest.raises(AgentError) as error:
            await _call(folder, folder.lead, action="read", path=path.name)
    assert error.value.code == "project_changed"
    assert path.read_bytes() == b"changed"


@pytest.mark.parametrize(
    "item",
    [
        {"name": "OUTCAR", "kind": "file", "size": True},
        {"name": "OUTCAR", "kind": "file", "size": -1},
        {"name": "OUTCAR", "kind": "file"},
        {"name": "labels", "kind": "directory", "size": 45},
    ],
)
def test_bad_remote_file_metadata_is_not_scientific_input(item: dict) -> None:
    with pytest.raises(AgentError) as error:
        project_files._page({"entries": [item]}, ProjectFiles())
    assert error.value.code == "project_changed"


async def test_recheck_identity_and_require_local_origin(folder: State) -> None:
    lead, worker = folder.lead, folder.worker
    async with folder.store.transaction():
        ordinary = await add_member(folder.store, lead.project_id, None, "ordinary")
    for scope in (
        replace(lead, local=False),
        replace(worker, session_id=ordinary),
        replace(worker, role="lead"),
        replace(worker, owner_id="other"),
        replace(worker, lead_id=str(uuid4())),
        replace(worker, project_id=str(uuid4())),
    ):
        with pytest.raises(AgentError):
            await _call(folder, scope)
    token = current_project.set(lead)
    try:
        with pytest.raises(AgentError):
            await folder.file_tool.handler(ProjectFiles(), ToolContext(worker.session_id, "run"))
    finally:
        current_project.reset(token)
    async with folder.store.transaction():
        await folder.store.db.execute(
            "DELETE FROM project_threads WHERE session_id=?", (worker.session_id,)
        )
    with pytest.raises(AgentError):
        await _call(folder, worker)


@pytest.mark.parametrize("directory", ["", "~/CO project", "absolute"])
async def test_remote_uses_only_selected_host_and_safe_helper(
    folder: State,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    directory: str,
) -> None:
    """Run the exact isolated SSH helper under a temporary HOME, without a network."""
    home = await asyncio.to_thread(tmp_path.resolve)
    default = f"~/ChemCode/projects/{folder.lead.project_id}"
    if directory == "absolute":
        directory = str(home / "O'Brien" / "Cu")
    base = directory or default
    root = home / base[2:] if base.startswith("~/") else Path(base)
    root.mkdir(parents=True)
    name = "Cu 'top' $1.xyz"
    (root / name).write_text("ΔE = 0.022 eV")
    (root / "link").symlink_to(root / name)
    calls, hosts = [], []

    async def run(command: str, *, input: str, check: bool) -> SimpleNamespace:
        assert not check and name not in command and base not in command
        assert json.loads(input)["root"] == base
        calls.append(command)
        binary, *arguments = shlex.split(command)
        assert binary == "python3" and arguments[:4] == ["-I", "-S", "-B", "-c"]
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            *arguments,
            env={"HOME": str(home)},
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await process.communicate(input.encode())
        assert process.returncode == 0, stderr.decode()
        return SimpleNamespace(stdout=stdout.decode(), exit_status=0)

    @asynccontextmanager
    async def connection(hosting: object, host: str) -> AsyncIterator[SimpleNamespace]:
        assert hosting is folder.agent_backends.hosting
        hosts.append(host)
        yield SimpleNamespace(run=run)

    monkeypatch.setattr(project_files, "connection", connection)
    await _bind(folder, directory, "project-ssh")
    for unsafe in ("~/other", "../input", ".ssh/id_rsa", "/tmp", "Archive"):
        with pytest.raises(AgentError):
            await _call(folder, folder.worker, path=unsafe)
    assert not hosts
    assert [r["name"] for r in (await _call(folder, folder.worker))["entries"]] == [name]
    preview = await _call(folder, folder.lead, action="read", path=name)
    assert preview["text"] == "ΔE = 0.022 eV" and preview["host_id"] == "project-ssh"
    with pytest.raises(AgentError, match="安全打开"):
        await _call(folder, folder.worker, action="read", path="link")
    assert len(calls) == 3 and len(set(calls)) == 1 and hosts == ["project-ssh"] * 3
    changed = root / "next"
    changed.write_text("ΔE = 0.033 eV")
    changed.replace(root / name)
    with pytest.raises(AgentError) as error:
        await _call(folder, folder.worker, action="read", path=name, version=preview["version"])
    assert error.value.code == "project_changed"


async def test_change_during_remote_read_discards_data_and_filters_bad_response(
    folder: State,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def run(*args: object, **kwargs: object) -> SimpleNamespace:
        return SimpleNamespace(stdout='{"size":5,"data":"aGVsbG8="}', exit_status=0)

    @asynccontextmanager
    async def connection(hosting: object, host: str) -> AsyncIterator[SimpleNamespace]:
        yield SimpleNamespace(run=run)
        await _bind(folder, "~/different")

    monkeypatch.setattr(project_files, "connection", connection)
    await _bind(folder, "~/old", "project-ssh")
    with pytest.raises(AgentError, match="已更新"):
        await _call(folder, folder.lead, action="read", path="POSCAR")
    for response in (
        {"entries": [{"name": ".ssh", "kind": "directory"}]},
        {"entries": [{"name": "../../other", "kind": "directory"}]},
        {"entries": [{"name": "OUTCAR", "kind": "file", "content": "extra"}]},
    ):
        with pytest.raises(AgentError):
            project_files._page(response, ProjectFiles())


async def test_existing_approval_blocks_before_ssh(
    folder: State,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    called = []

    def forbidden(*args: object) -> None:
        called.append(args)
        raise AssertionError("SSH should not start")

    monkeypatch.setattr(project_files, "connection", forbidden)
    await _bind(folder, "~/CO", "project-ssh")
    registry = ToolRegistry([folder.file_tool])
    call = ToolCall(
        id="request", type="function", function=FunctionCall(name="project_files", arguments="{}")
    )
    broker = folder.agent_backends.approvals
    session = folder.lead.session_id
    token = current_project.set(folder.lead)
    approval = current_tool_approval.set(broker)
    task = asyncio.create_task(registry.execute(call, ToolContext(session, "test")))
    try:
        for _ in range(150):
            pending = await broker.list_pending(session)
            if pending or task.done():
                break
            await asyncio.sleep(0.01)
        assert pending and pending[0]["title"].endswith("project_files")
        assert not called
        await broker.resolve(session, pending[0]["id"], False)
        result = await asyncio.wait_for(task, 3)
        assert not result.success and result.result["error"] == "tool_declined"
        assert not called
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        current_tool_approval.reset(approval)
        current_project.reset(token)
