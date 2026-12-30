"""One launchd-owned Chem Code instance, with separate native and browser access."""

import asyncio
import json
import logging
import os
import shutil
import socket
import sqlite3
import sys
import time
from pathlib import Path
from secrets import compare_digest, token_urlsafe
from tempfile import TemporaryDirectory

import uvicorn
from fastapi import FastAPI
from starlette.datastructures import Headers
from starlette.requests import cookie_parser
from starlette.responses import HTMLResponse, PlainTextResponse, RedirectResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

from chemistry_agent.api import WEB_DIRECTORY, create_app
from chemistry_agent.desktop import (
    HOST,
    TOKEN_HEADER,
    DesktopAccess,
    configure_local_agent,
    workspace_settings,
)
from chemistry_agent.shared_upgrade import BUSY_SQL, complete_bundle, installed_build

NATIVE = 17895
WEB = 8768
WEB_ORIGIN = f"http://{HOST}:{WEB}"
BROWSER_COOKIE = "chem_code_local_web"
NO_STORE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
logger = logging.getLogger("uvicorn.error")


def pairing_page() -> HTMLResponse:
    """Exchange a short-lived fragment without sending it in a URL or referrer."""
    nonce = token_urlsafe(18)
    return HTMLResponse(
        f"""<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Chem Code</title><style nonce="{nonce}">
        :root{{color-scheme:light dark;font:15px/1.65 -apple-system,system-ui,sans-serif}}
        body{{margin:0;display:grid;min-height:100vh;place-items:center}}
        main{{max-width:27em;margin:2rem}}h1{{font-size:1.35rem}}p{{opacity:.82}}
        </style><main><h1>Chem Code</h1>
        <p id="status">首次连接时，请在 Mac 版的「文件」菜单中选择「在浏览器中打开」。</p>
        </main><script nonce="{nonce}">
        const ticket=location.pathname==="/__pair" ? location.hash.slice(1) : "";
        history.replaceState(null,"","/");
        if(/^[A-Za-z0-9_-]{{43}}$/.test(ticket)){{
          const statusText=document.getElementById("status");
          statusText.textContent="正在连接本机工作区…";
          fetch("/__pair",{{method:"POST",headers:{{"X-Chem-Code-Pair":ticket}}}})
            .then(r=>{{if(!r.ok)throw Error();location.replace("/");}})
            .catch(()=>{{statusText.textContent="连接已失效，请从 Mac 版「文件」菜单重新打开。";}});
        }}
        </script></html>""",
        headers=NO_STORE
        | {
            "Content-Security-Policy": (
                f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
                "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
            )
        },
    )


class SharedAccess:
    """Share one ASGI lifespan and lock, never the native bootstrap or its cookie."""

    def __init__(self, app: ASGIApp, native_key: str, browser_key: str, mcp_file: Path):
        self.app = app
        self.native = DesktopAccess(app, native_key, NATIVE, mcp_file)
        self.browser_key = browser_key
        self.identity = token_urlsafe(24)
        self.tickets: dict[str, float] = {}

    def issue(self) -> str:
        now = time.monotonic()
        self.tickets = {key: expiry for key, expiry in self.tickets.items() if expiry > now}
        ticket = token_urlsafe(32)
        self.tickets[ticket] = now + 60
        return ticket

    def browser_response(self, scope: Scope, headers: Headers) -> Response | None:
        host = headers.get("host")
        origin = headers.get("origin")
        path = scope["path"]
        if (
            host == f"localhost:{WEB}"
            and scope["type"] == "http"
            and scope["method"] == "GET"
            and path == "/"
        ):
            return RedirectResponse(WEB_ORIGIN + "/", headers=NO_STORE)
        if (
            scope["type"] == "http"
            and scope["method"] == "GET"
            and path == "/"
            and host == f"{HOST}:{WEB}"
            and headers.get("sec-fetch-mode") == "navigate"
            and headers.get("sec-fetch-dest") == "document"
            and headers.get("sec-fetch-site") in {"cross-site", "same-site"}
        ):
            # A bookmark opened from another site must enter a same-origin context first.
            return HTMLResponse(
                '<!doctype html><meta name="referrer" content="no-referrer">'
                '<script>location.replace("/")</script>',
                headers=NO_STORE,
            )
        if (
            host != f"{HOST}:{WEB}"
            or origin not in {None, WEB_ORIGIN}
            or headers.get("sec-fetch-site") not in {None, "none", "same-origin"}
            or (scope["type"] == "websocket" and origin != WEB_ORIGIN)
            or path.startswith("/__desktop/")
        ):
            return Response(status_code=403)
        if scope["type"] == "http" and path == "/__pair":
            if scope["method"] == "GET":
                return pairing_page()
            if scope["method"] == "POST" and origin == WEB_ORIGIN:
                expiry = self.tickets.pop(headers.get("x-chem-code-pair", ""), 0)
                if expiry > time.monotonic():
                    response = Response(status_code=204, headers=NO_STORE)
                    response.set_cookie(
                        BROWSER_COOKIE,
                        self.browser_key,
                        max_age=90 * 86400,
                        httponly=True,
                        samesite="strict",
                    )
                    return response
            return Response(status_code=403)
        session = cookie_parser(headers.get("cookie", "")).get(BROWSER_COOKIE, "")
        if compare_digest(session.encode(), self.browser_key.encode()):
            return None
        if scope["type"] == "http" and scope["method"] == "GET" and path == "/":
            return pairing_page()
        return Response(status_code=403)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        # Dispatch on the socket that accepted this connection, never just the Host header.
        port = scope["server"][1]
        if port == NATIVE:
            if (
                scope["type"] == "http"
                and headers.get("host") == self.native.host
                and not headers.get("origin")
                and headers.get("sec-fetch-site") in {None, "none"}
            ):
                if scope["method"] == "GET" and scope["path"] == "/__desktop/identity":
                    await PlainTextResponse(self.identity, headers=NO_STORE)(scope, receive, send)
                    return
                if (
                    scope["method"] == "POST"
                    and scope["path"] == "/__desktop/ticket"
                    and self.native.matches(headers.get(TOKEN_HEADER, ""))
                ):
                    await PlainTextResponse(self.issue(), headers=NO_STORE)(scope, receive, send)
                    return
            if scope["type"] == "http" and scope["path"] == "/__desktop/ticket":
                await Response(status_code=403)(scope, receive, send)
                return
            await self.native(scope, receive, send)
            return
        response = (
            self.browser_response(scope, headers) if port == WEB else Response(status_code=403)
        )
        if response is None:
            await self.app(scope, receive, send)
        elif scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
        else:
            await response(scope, receive, send)


def private_key(path: Path) -> str:
    if not path.exists():
        with path.open("x") as file:
            file.write(token_urlsafe(32) + "\n")
    if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError("Chem Code requires a private key file.")
    secret = path.read_text().strip()
    if len(secret) < 32 or not secret.isascii():
        raise ValueError("Invalid local key")
    return secret


def stage_web(source: Path, destination: Path) -> Path:
    """Keep HTML and its module graph on the same release as this process."""
    return shutil.copytree(
        source,
        destination,
        copy_function=shutil.copyfile,
        ignore=lambda _, names: [name for name in names if name.casefold() == "archive"],
    )


class BundleUpgrade:
    """Let launchd replace an idle worker. Never interrupt a terminal or model call."""

    def __init__(self, app: FastAPI, contents: Path, build: str) -> None:
        self.app = app
        self.contents = contents
        self.build = build
        self.verified = ""

    async def check(self, server: uvicorn.Server) -> None:
        target = installed_build(self.contents)
        if not target or target == self.build or server.should_exit:
            return
        if target != self.verified:
            if not await asyncio.to_thread(complete_bundle, self.contents):
                return
            self.verified = target
        state = self.app.state
        plans = state.calculation_chat.plans
        try:
            async with state.store.lock:
                if await state.store._one(BUSY_SQL):
                    return
                # Recheck in-memory work after the last await. A WebSocket
                # stays in the server's task set until its terminal closes.
                if (
                    server.server_state.tasks
                    or state.chat_queue.tasks
                    or state.agent_backends.context.tasks
                    or state.project_service.reviews
                    or plans.dispatcher.tasks
                    or plans.summarizing
                    or plans.repair_tasks
                    or any(lock.locked() for lock in plans.locks.values())
                    or installed_build(self.contents) != target
                ):
                    return
                logger.info("Updated Chem Code bundle verified. Restarting idle shared service.")
                server.should_exit = True
        except sqlite3.Error:
            logger.warning("Workspace activity check unavailable. Deferring update.")


def main() -> None:
    os.umask(0o077)
    os.environ.pop("CODEX_HOME", None)
    root = Path(os.environ["CHEM_CODE_DESKTOP_DATA"]).resolve()
    settings = workspace_settings(root, NATIVE)
    control = root.parent / "Chem Code Shared"
    control.mkdir(mode=0o700, exist_ok=True)
    info = control.stat()
    if control.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Chem Code requires a private service directory.")
    ready = control / "ready.json"
    contents = Path(sys.executable).parents[3]
    build = installed_build(contents)
    with (
        socket.create_server((HOST, NATIVE)) as native,
        socket.create_server((HOST, WEB)) as web,
        TemporaryDirectory(prefix="chem-code-ui-") as temporary,
    ):
        mcp = root / "knowledge-mcp.token"
        if not mcp.exists():
            private_key(mcp)
        key = private_key(control / "native.key")
        assets = stage_web(WEB_DIRECTORY, Path(temporary) / "web")
        if build and installed_build(contents) != build:
            return  # Replaced mid-startup. Do not publish a mixed workspace.
        app = create_app(settings, prepare_local=configure_local_agent, web_directory=assets)
        app.state.desktop_build = build
        access = SharedAccess(app, key, private_key(control / "browser.key"), mcp)
        upgrade = BundleUpgrade(app, contents, build)

        async def check_upgrade() -> None:
            await upgrade.check(server)

        config = uvicorn.Config(
            access,
            host=HOST,
            port=NATIVE,
            proxy_headers=False,
            access_log=False,
            timeout_graceful_shutdown=8,
            callback_notify=check_upgrade if build else None,
            timeout_notify=3,
        )
        server = uvicorn.Server(config)
        manifest = {
            "identity": access.identity,
            "pid": os.getpid(),
            "root": str(root),
            "build": build,
        }
        pending = control / f"ready-{os.getpid()}.tmp"
        pending.write_text(json.dumps(manifest))
        pending.replace(ready)
        try:
            asyncio.run(server.serve(sockets=[native, web]))
        finally:
            ready.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
