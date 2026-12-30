"""Local-only interactive SSH terminals for configured remote hosts."""

import asyncio
import json
import shlex
from collections import OrderedDict
from contextlib import AsyncExitStack, suppress
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any
from uuid import UUID, uuid4

from fastapi import APIRouter, FastAPI, Request, WebSocket, WebSocketDisconnect
from starlette.responses import FileResponse

from chemistry_agent.agents.adapters.service import BackendSettings
from chemistry_agent.compute.hosts.connection import connection
from chemistry_agent.compute.hosts.native import RemoteNative, chosen_directory, workspace
from chemistry_agent.compute.hosts.registry import validate_directory
from chemistry_agent.compute.routes import LOCAL_HOSTS, local_service
from chemistry_agent.compute.slurm.slurm_jobs import queue_request
from chemistry_agent.core.errors import AgentError

router = APIRouter()


@dataclass(frozen=True)
class QueueTarget:
    host: str
    alias: str
    directory: str
    payload: dict


def ssh_hosts(app: FastAPI) -> dict:
    return {
        row["id"]: row
        for row in app.state.agent_backends.hosting.hosts()
        if row["enabled"] and row["transport"] == "ssh" and row["id"] != "local"
    }


def remember_job(app: FastAPI, host: str, payload: dict, directory: str) -> str:
    """Remember a directory returned by the job browser, never a client-provided shell path."""
    row = ssh_hosts(app).get(host)
    if not row or not directory.startswith("/") or not directory.isprintable():
        return ""
    if "archive" in (part.casefold() for part in PurePosixPath(directory).parts):
        return ""
    try:
        if validate_directory(directory) != directory or len(directory) > 4096:
            return ""
    except ValueError:
        return ""
    target = QueueTarget(host, row.get("ssh_alias") or host, directory, payload)
    cache = getattr(app.state, "queue_terminals", None)
    if cache is None:
        cache = app.state.queue_terminals = OrderedDict()
    key = next((identifier for identifier, item in cache.items() if item == target), None)
    if key is None:
        key = uuid4().hex
        cache[key] = target
    cache.move_to_end(key)
    if len(cache) > 512:
        cache.popitem(last=False)
    return key


def queue_target(app: FastAPI, key: str) -> QueueTarget:
    item = getattr(app.state, "queue_terminals", {}).get(key)
    row = ssh_hosts(app).get(item.host) if item else None
    if not item or not row or (row.get("ssh_alias") or item.host) != item.alias:
        raise AgentError("terminal_moved", "作业已变更，请从作业监控重新打开。", 409)
    return item


async def location(app: FastAPI, session: str | None = None) -> dict:
    """Resolve approved choices without starting SSH, creating a chat or preparing a workspace."""
    backends = app.state.agent_backends
    hosts = ssh_hosts(app)
    targets: list[dict[str, str]] = []
    result: dict[str, Any] = {"targets": targets}

    def add(identifier: str, path: str, kind: str, number: str = "") -> None:
        if not isinstance(identifier, str) or identifier not in hosts:
            return
        if (
            not isinstance(path, str)
            or not path
            or len(path) > 4096
            or not path.isprintable()
            or path != path.strip()
        ):
            return
        try:
            directory = validate_directory(path)
        except ValueError:
            return
        if not directory or any(
            row["host"] == identifier and row["directory"] == directory for row in targets
        ):
            return
        name = hosts[identifier]["name"]
        targets.append(
            {
                "host": identifier,
                "name": name,
                "directory": directory,
                "kind": kind,
                "job_id": number,
                "label": f"{name} · {number or directory}",
            }
        )

    if session:
        binding = await backends.binding(session)
        config = BackendSettings.model_validate_json(binding["config"])
        host = backends.hosting.host(config.host_id)
        directory = chosen_directory(config, session)
        if not directory:
            if host["id"] == "local":
                directory = str(workspace(backends, config, session))
            elif backends.hosting.data().get("installation"):
                # A never-started remote workspace has no directory yet. Looking
                # at the terminal picker must not generate an installation ID.
                directory = RemoteNative(backends, config, session, binding["backend"]).workspace
        result.update(
            host=host["id"], name=host["name"], directory=directory, terminal=host["id"] in hosts
        )
        add(host["id"], directory, "session")
        chat = app.state.calculation_chat
        if (chat.root / session / "slurm_jobs").is_dir():
            for job in await asyncio.to_thread(chat.list_records, session, "slurm_jobs"):
                if isinstance(job, dict):
                    number = job.get("scheduler_job_id") or job.get("name") or ""
                    add(job.get("host", ""), job.get("remote_directory", ""), "job", str(number))
    for remote in hosts:
        add(remote, "~/", "home")
    return result


@router.get("/api/hosting/sessions/{session_id}/location")
async def session_location(session_id: UUID, request: Request) -> dict:
    local_service(request)
    await request.app.state.store.require_session(str(session_id), request.state.user_id)
    return await location(request.app, str(session_id))


@router.get("/api/hosting/terminal/targets")
async def server_targets(request: Request, queue: str = "") -> dict:
    local_service(request)
    result = await location(request.app)
    if queue:
        item = queue_target(request.app, queue)
        name = ssh_hosts(request.app)[item.host]["name"]
        result["targets"].insert(
            0,
            {
                "host": item.host,
                "name": name,
                "kind": "job",
                "directory": item.directory,
                "job_id": item.payload["job_id"],
                "label": f"{name} · {item.payload['job_id']}",
                "queue": queue,
            },
        )
    return result


@router.get("/terminal", include_in_schema=False)
@router.get("/terminal/{session_id}", include_in_schema=False)
async def page(request: Request, session_id: UUID | None = None) -> FileResponse:
    local_service(request)
    return FileResponse(
        request.app.state.web_directory / "terminal.html",
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        },
    )


async def _input(proc: Any, raw: str) -> None:
    if not isinstance(raw, str) or len(raw) > 400_000:
        raise ValueError
    message = json.loads(raw)
    if not isinstance(message, dict):
        raise ValueError
    if message.get("type") == "input":
        value = message.get("data")
        if not isinstance(value, str) or len(data := value.encode()) > 65_536:
            raise ValueError
        proc.stdin.write(data)
        await proc.stdin.drain()
    elif message.get("type") == "resize":
        cols, rows = message.get("cols"), message.get("rows")
        if (
            type(cols) is not int
            or type(rows) is not int
            or not (2 <= cols <= 1000 and 1 <= rows <= 500)
        ):
            raise ValueError
        proc.change_terminal_size(cols, rows)
    else:
        raise ValueError


async def _login_command(
    app: FastAPI, session: str | None, host: str, directory: str, job: QueueTarget | None = None
) -> str:
    """Re-evaluate the same trusted destinations on every connect, including retries."""
    if session is not None:
        await app.state.store.require_session(session, None)
    if job:
        valid = not session and (host, directory) == (job.host, job.directory)
    else:
        actual = await location(app, session)
        valid = any(
            (host, directory) == (row["host"], row["directory"]) for row in actual["targets"]
        )
    if not valid:
        raise AgentError("terminal_moved", "主机或目录已更改，请从工作区重新打开。", 409)
    path = validate_directory(directory)
    quoted = '"$HOME"/' + shlex.quote(path[2:]) if path.startswith("~/") else shlex.quote(path)
    return f'cd -- {quoted} && exec "${{SHELL:-/bin/sh}}" -l'


async def relay(socket: WebSocket, session: str | None, host: str, directory: str) -> None:
    """Watch disconnects even during the SSH handshake, and close the PTY on either EOF."""
    proc = None

    async def output() -> None:
        nonlocal proc
        key = socket.query_params.get("queue")
        job = queue_target(socket.app, key) if key else None
        command = await _login_command(socket.app, session, host, directory, job)
        async with AsyncExitStack() as stack:
            async with asyncio.timeout(45):
                hosting = socket.app.state.agent_backends.hosting
                ssh = await stack.enter_async_context(connection(hosting, host))
                if job:
                    # A job may leave the queue or an ID may be reused between preview and connect.
                    result = await queue_request(ssh, job.payload | {"action": "queue_root"})
                    if result.get("directory") != directory:
                        raise AgentError(
                            "terminal_moved", "作业已变更，请从作业监控重新打开。", 409
                        )
                proc = await stack.enter_async_context(
                    ssh.create_process(command, term_type="xterm-256color", encoding=None)
                )
            await socket.send_json({"status": "connected"})
            while data := await proc.stdout.read(16384):
                await socket.send_bytes(data)

    async def keyboard() -> None:
        while True:
            event = await socket.receive()
            if event["type"] == "websocket.disconnect":
                return
            if proc is None or "text" not in event:
                raise ValueError
            await _input(proc, event["text"])

    tasks = {asyncio.create_task(output()), asyncio.create_task(keyboard())}
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def _serve(socket: WebSocket, session: str | None, host: str, directory: str) -> None:
    # HTTP middleware does not authenticate WebSocket upgrades. Enforce the
    # same loopback-only boundary plus a mandatory exact browser origin.
    url = socket.url
    origin = f"{'https' if url.scheme == 'wss' else 'http'}://{url.netloc}"
    if (
        socket.app.state.settings.auth_enabled
        or url.hostname not in LOCAL_HOSTS
        or not socket.client
        or socket.client.host not in LOCAL_HOSTS
        or socket.headers.getlist("origin") != [origin]
    ):
        await socket.close(code=1008)
        return
    await socket.accept()
    error = ""
    try:
        await relay(socket, session, host, directory)
    except WebSocketDisconnect:
        return
    except AgentError as exc:
        error = exc.message
    except TimeoutError:
        error = "终端连接超时，请重试。"
    except (ValueError, RecursionError):
        error = "终端输入无效，连接已关闭。"
    except OSError:
        error = "连接中断，请检查服务器后重新连接。"
    finally:
        with suppress(RuntimeError, WebSocketDisconnect, OSError):
            if error:
                await socket.send_json({"error": error})
            await socket.close()


@router.websocket("/api/hosting/sessions/{session_id}/terminal")
async def terminal(socket: WebSocket, session_id: UUID, host: str, directory: str) -> None:
    await _serve(socket, str(session_id), host, directory)


@router.websocket("/api/hosting/terminal")
async def server_terminal(socket: WebSocket, host: str, directory: str) -> None:
    await _serve(socket, None, host, directory)
