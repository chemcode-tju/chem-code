"""No login shell or SSH profile is used. A raw local PTY echoes bytes for the bridge."""

import asyncio
import json
import os
import termios
import threading
import tty
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import PurePosixPath
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from chemistry_agent.api import create_app
from chemistry_agent.compute.hosts import terminal
from chemistry_agent.core.config import Settings
from chemistry_agent.storage import file_browser

ORIGIN = "http://localhost:9081"
WS = "ws://localhost:9081"
TARGETS = "/api/hosting/terminal/targets"


def address(host: str = "one", directory: str = "~/", session: str = "") -> str:
    path = f"/sessions/{session}" if session else ""
    query = urlencode({"host": host, "directory": directory})
    return f"{WS}/api/hosting{path}/terminal?{query}"


class EchoPTY:
    """Use a kernel PTY with no subprocess, no command execution and no disk input."""

    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.primary, self.secondary = os.openpty()
        tty.setraw(self.secondary)
        self.stdin = self
        self.stdout = asyncio.StreamReader()
        self.loop.add_reader(self.primary, self._read)
        self.loop.add_reader(self.secondary, self._echo)
        os.write(self.secondary, b"ready")

    def _read(self) -> None:
        self.stdout.feed_data(os.read(self.primary, 1024))

    def _echo(self) -> None:
        data = os.read(self.secondary, 1024)
        if data == b"\x04":
            self.stdout.feed_eof()
        else:
            os.write(self.secondary, data)

    def write(self, data: bytes) -> None:
        os.write(self.primary, data)

    async def drain(self) -> None:
        await asyncio.sleep(0)

    def change_terminal_size(self, cols: int, rows: int) -> None:
        termios.tcsetwinsize(self.secondary, (rows, cols))
        actual_rows, actual_cols = termios.tcgetwinsize(self.secondary)
        os.write(self.secondary, f"{actual_cols}x{actual_rows}".encode())

    def close(self) -> None:
        for fd in (self.primary, self.secondary):
            self.loop.remove_reader(fd)
            os.close(fd)


class FakeSSH:
    def __init__(self) -> None:
        self.connections: list[str] = []
        self.commands: list[str] = []
        self.open_count = 0
        self.wait_for_login = False
        self.started = threading.Event()
        self.stopped = threading.Event()

    @asynccontextmanager
    async def connect(self, hosting: Any, host: str) -> AsyncIterator["FakeSSH"]:
        self.connections.append(host)
        self.started.set()
        try:
            if self.wait_for_login:
                await asyncio.Event().wait()
            yield self
        finally:
            self.stopped.set()

    @asynccontextmanager
    async def create_process(
        self, command: str, *, term_type: str, encoding: None
    ) -> AsyncIterator[EchoPTY]:
        assert term_type == "xterm-256color" and encoding is None
        self.commands.append(command)
        pty = EchoPTY()
        self.open_count += 1
        try:
            yield pty
        finally:
            pty.close()
            self.open_count -= 1


@pytest.fixture
def local(
    settings_factory: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[TestClient, FakeSSH]]:
    app = create_app(settings_factory())
    ssh = FakeSSH()
    monkeypatch.setattr(terminal, "connection", ssh.connect)
    with TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        hosts = [
            {"id": "local", "name": "Mac", "transport": "local", "enabled": True},
            {"id": "one", "name": "HPC 1", "transport": "ssh", "enabled": True},
            {"id": "two", "name": "HPC 2", "transport": "ssh", "enabled": True},
            {"id": "off", "name": "Disabled", "transport": "ssh", "enabled": False},
        ]
        monkeypatch.setattr(app.state.agent_backends.hosting, "hosts", lambda: hosts)
        yield client, ssh
    assert ssh.open_count == 0


def test_standalone_tabs_use_distinct_ptys_without_creating_chat(
    local: tuple[TestClient, FakeSSH],
) -> None:
    client, ssh = local
    sessions = client.get("/sessions").json()
    page = client.get("/terminal?host=two")
    assert page.status_code == 200 and 'id="terminal"' in page.text
    targets = client.get(TARGETS).json()["targets"]
    assert [(row["host"], row["directory"]) for row in targets] == [("one", "~/"), ("two", "~/")]
    assert not ssh.connections
    with (
        client.websocket_connect(address(), headers={"Origin": ORIGIN}) as first,
        client.websocket_connect(address("two"), headers={"Origin": ORIGIN}) as second,
    ):
        for ws in [first, second]:
            assert ws.receive_json() == {"status": "connected"}
            assert ws.receive_bytes() == b"ready"
        assert ssh.open_count == 2
        second.send_json({"type": "input", "data": "界面水\x03"})
        first.send_json({"type": "resize", "cols": 135, "rows": 41})
        assert first.receive_bytes() == b"135x41"
        assert second.receive_bytes() == "界面水\x03".encode()
        first.send_json({"type": "input", "data": "\x04"})
        with pytest.raises(WebSocketDisconnect):
            first.receive_bytes()
        assert ssh.open_count == 1
        second.send_json({"type": "input", "data": "still here"})
        assert second.receive_bytes() == b"still here"
    assert sorted(ssh.connections) == ["one", "two"]
    assert client.get("/sessions").json() == sessions


def test_queue_directory_rechecked_on_same_ssh_before_starting_pty(
    local: tuple[TestClient, FakeSSH], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, ssh = local
    root = "/work/round 2"
    current = root
    payload = {"job_id": "34_2", "submitted": "2026-12-23T17:19:41", "history": False}
    lookups = []

    class Remote(file_browser.RemoteFilesystem):
        async def entries(self, base: PurePosixPath, path: PurePosixPath) -> list[dict]:
            assert str(base) == root and not path.parts
            return []

    @asynccontextmanager
    async def files(request: Any, job: file_browser.JobLocation) -> AsyncIterator[tuple]:
        assert job.host == "two" and job.payload() == payload
        yield Remote(ssh, None, None, None), PurePosixPath(root)

    terminal_process = ssh.create_process

    @asynccontextmanager
    async def check(command: str, **options: Any) -> AsyncIterator[Any]:
        if "term_type" in options:
            async with terminal_process(command, **options) as pty:
                yield pty
            return
        assert "python3" in command and options["encoding"] is None and ssh.open_count == 0
        stdout = asyncio.StreamReader()
        stdout.feed_data(b"H")
        stdout.feed_eof()

        async def communicate(data: bytes) -> tuple[bytes, bytes]:
            lookups.append(json.loads(data))
            return json.dumps({"directory": current}).encode(), b""

        yield SimpleNamespace(exit_status=0, stdout=stdout, stdin=None, communicate=communicate)

    monkeypatch.setattr(file_browser, "job_filesystem", files)
    monkeypatch.setattr(ssh, "create_process", check)
    params = payload | {"source": "job:two", "terminal": True}
    key = client.get("/api/file-browser/directory", params=params).json()["terminal_job"]
    assert len(key) == 32
    targets = client.get(TARGETS, params={"queue": key}).json()["targets"]
    assert targets[0]["directory"] == root and targets[0]["job_id"] == "34_2"
    assert targets[0]["queue"] == key and targets[0]["kind"] == "job"
    assert client.get(TARGETS, params={"queue": "expired"}).status_code == 409
    assert not ssh.connections
    url = address("two", root) + f"&queue={key}"
    with client.websocket_connect(url, headers={"origin": ORIGIN}) as ws:
        assert ws.receive_json() == {"status": "connected"}
        assert ws.receive_bytes() == b"ready"
    current = "/work/other"
    for stale in (url, address("one", root) + f"&queue={key}", address("two", current)):
        with client.websocket_connect(stale, headers={"origin": ORIGIN}) as ws:
            assert ws.receive_json().get("error")
    assert lookups == [payload | {"action": "queue_root"}] * 2
    assert len(ssh.commands) == 1 and ssh.commands[0].startswith("cd -- '/work/round 2'")


def test_session_targets_rechecked_at_upgrade(
    local: tuple[TestClient, FakeSSH], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, ssh = local
    state = client.app.state
    session = client.post("/sessions", json={}).json()["id"]
    path = "/work/ion's site"
    config = terminal.BackendSettings(host_id="two", working_directory=path)

    async def binding(identifier: str) -> dict:
        assert identifier == session
        return {"backend": "builtin", "config": config.model_dump_json()}

    monkeypatch.setattr(state.agent_backends, "binding", binding)
    chat = state.calculation_chat
    job = str(uuid4())

    def record(identifier: str, directory: str) -> None:
        chat.save(
            session,
            "slurm_jobs",
            identifier,
            {"host": "one", "remote_directory": directory, "scheduler_job_id": "34_2"},
        )

    record(job, "/work/step 2")
    for bad_path in [
        "/work/../other",
        "/work/site ",
        "relative",
        "/work/\rhidden",
        "/work/\x1b",
        "/work/archive/old",
    ]:
        record(str(uuid4()), bad_path)
    targets = client.get(f"/api/hosting/sessions/{session}/location").json()["targets"]
    assert [(row["kind"], row["host"], row["directory"]) for row in targets] == [
        ("session", "two", path),
        ("job", "one", "/work/step 2"),
        ("home", "one", "~/"),
        ("home", "two", "~/"),
    ]
    assert targets[1]["job_id"] == "34_2"
    with client.websocket_connect(address("two", path, session), headers={"origin": ORIGIN}) as ws:
        assert ws.receive_json() == {"status": "connected"}
        assert ws.receive_bytes() == b"ready"
    assert ssh.commands == ["cd -- '/work/ion'\"'\"'s site' && exec \"${SHELL:-/bin/sh}\" -l"]
    record(job, "/work/step 3")
    for url in [
        address("one", "/work/step 2", session),
        address("two", "/work/step 3", session),
        address("two", path),
        address("one", "/work/step 3"),
        address(session=str(uuid4())),
        address("off"),
        address("local"),
        address("unconfigured"),
        address(directory="~/../other"),
        address(directory="~/\n"),
    ]:
        with client.websocket_connect(url, headers={"origin": ORIGIN}) as ws:
            assert ws.receive_json().get("error")
    assert ssh.connections == ["two"]


def test_other_account_not_available_to_local_workspace(local: tuple[TestClient, FakeSSH]) -> None:
    client, ssh = local
    store = client.app.state.store

    async def other_chat() -> str:
        async with store.transaction():
            await store.db.execute(
                "INSERT INTO users(id,username,password_hash,created_at) "
                "VALUES('other','other','',0)"
            )
        return (await store.create_session("Private", "other"))["id"]

    session = client.portal.call(other_chat)
    assert client.get(f"/api/hosting/sessions/{session}/location").status_code == 404
    with client.websocket_connect(address(session=session), headers={"origin": ORIGIN}) as ws:
        assert ws.receive_json().get("error")
    assert not ssh.connections


def test_local_only_and_exact_origin(
    local: tuple[TestClient, FakeSSH], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, ssh = local
    for origin in ["", "http://localhost:9082", "http://example.invalid"]:
        headers = {"origin": origin} if origin else {}
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect(address(), headers=headers),
        ):
            pass
    assert client.get(TARGETS, headers={"origin": "http://example.invalid"}).status_code == 403
    assert client.get(TARGETS, headers={"host": "example.invalid"}).status_code == 403
    with (
        pytest.raises(WebSocketDisconnect),
        client.websocket_connect(
            address().replace("localhost", "example.invalid"),
            headers={"origin": ORIGIN.replace("localhost", "example.invalid")},
        ),
    ):
        pass
    remote = TestClient(client.app, base_url=ORIGIN, client=("192.0.2.1", 50000))
    try:
        assert remote.get(TARGETS).status_code == 403
        with (
            pytest.raises(WebSocketDisconnect),
            remote.websocket_connect(address(), headers={"origin": ORIGIN}),
        ):
            pass
    finally:
        remote.close()
    monkeypatch.setattr(client.app.state.settings, "auth_enabled", True)
    assert client.get(TARGETS).status_code in {401, 403}
    assert client.get("/terminal").status_code in {401, 403}
    with (
        pytest.raises(WebSocketDisconnect),
        client.websocket_connect(address(), headers={"origin": ORIGIN}),
    ):
        pass
    assert not ssh.connections


def test_closing_during_handshake_cancels_login(local: tuple[TestClient, FakeSSH]) -> None:
    client, ssh = local
    ssh.wait_for_login = True
    with client.websocket_connect(address(), headers={"origin": ORIGIN}):
        assert ssh.started.wait(2)
    assert ssh.stopped.wait(2)
    assert not ssh.commands


def test_reject_invalid_messages_and_close_pty(local: tuple[TestClient, FakeSSH]) -> None:
    client, ssh = local
    for message in [
        None,
        {"type": "input", "data": "x" * 65537},
        {"type": "resize", "cols": 10, "rows": False},
        {"type": "run"},
    ]:
        with client.websocket_connect(address(), headers={"origin": ORIGIN}) as ws:
            assert ws.receive_json() == {"status": "connected"}
            assert ws.receive_bytes() == b"ready"
            ws.send_json(message)
            assert ws.receive_json().get("error")
    assert ssh.open_count == 0
