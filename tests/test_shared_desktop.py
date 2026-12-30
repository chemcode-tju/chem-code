"""The two loopback listeners must share state, never bootstrap credentials."""

from pathlib import Path

import httpx
import pytest
from chemistry_agent.api import create_app
from fastapi import FastAPI
from fastapi.testclient import TestClient

from chemistry_agent.desktop import COOKIE, TOKEN_HEADER
from chemistry_agent.shared_desktop import BROWSER_COOKIE, NATIVE, WEB_ORIGIN, SharedAccess

NATIVE_ORIGIN = f"http://127.0.0.1:{NATIVE}"


async def test_native_and_browser_share_one_workspace(settings_factory, tmp_path: Path):
    settings = settings_factory(automation_enabled=True, platform_agent_enabled=False)
    app = create_app(settings)
    mcp = tmp_path / "mcp"
    mcp.write_text("fixture")
    service = SharedAccess(app, "native", "web", mcp)
    transport = httpx.ASGITransport(app=service)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url=NATIVE_ORIGIN) as mac,
        httpx.AsyncClient(transport=transport, base_url=WEB_ORIGIN) as browser,
    ):
        assert (await browser.get("/sessions")).status_code == 403
        assert (await browser.get("/")).text.find("在浏览器中打开") > 0
        assert (await mac.get("/__desktop/identity")).text == service.identity
        auth = {TOKEN_HEADER: "native"}
        assert (await mac.get("/__desktop/start", headers=auth)).status_code == 303
        assert COOKIE in mac.cookies
        assert (await browser.post("/__desktop/ticket", headers=auth)).status_code == 403
        assert (await mac.post("/__desktop/ticket")).status_code == 403
        ticket = (await mac.post("/__desktop/ticket", headers=auth)).text
        pair = {"X-Chem-Code-Pair": ticket, "Origin": WEB_ORIGIN}
        assert (await browser.post("/__pair", headers=pair | {"Origin": "null"})).status_code == 403
        result = await browser.post("/__pair", headers=pair)
        assert result.status_code == 204 and "HttpOnly" in result.headers["set-cookie"]
        assert BROWSER_COOKIE in browser.cookies and COOKIE not in browser.cookies
        assert (await browser.post("/__pair", headers=pair)).status_code == 403
        expired = service.issue()
        service.tickets[expired] = 0
        stale = pair | {"X-Chem-Code-Pair": expired}
        assert (await browser.post("/__pair", headers=stale)).status_code == 403

        new = (await mac.post("/sessions", json={"title": "Cu"})).json()
        assert (await browser.get("/sessions")).json()[0]["id"] == new["id"]
        folder = (await browser.post("/api/projects", json={"name": "CO"})).json()
        assert (await mac.get("/api/projects")).json()[0]["id"] == folder["id"]
        assert (await browser.get("/api/chat/activity")).json() == (
            await mac.get("/api/chat/activity")
        ).json()
        for headers in (
            {"Host": f"127.0.0.1:{NATIVE}"},
            {"Origin": "https://other.invalid"},
            {"Sec-Fetch-Site": "same-site"},
            {"Sec-Fetch-Site": "cross-site"},
            {"Cookie": f"{COOKIE}=native"},
        ):
            assert (await browser.get("/sessions", headers=headers)).status_code == 403


def test_browser_socket_needs_browser_session_and_origin(tmp_path: Path):
    from fastapi import WebSocket
    from starlette.websockets import WebSocketDisconnect

    app = FastAPI()

    @app.websocket("/events")
    async def events(connection: WebSocket):
        await connection.accept()
        await connection.send_text("hello")

    mcp = tmp_path / "mcp"
    mcp.write_text("fixture")
    service = SharedAccess(app, "native", "web", mcp)
    url = WEB_ORIGIN.replace("http://", "ws://") + "/events"
    with TestClient(service, base_url=WEB_ORIGIN) as client:
        headers = {"Origin": WEB_ORIGIN, "Cookie": f"{BROWSER_COOKIE}=web"}
        with client.websocket_connect(url, headers=headers) as connection:
            assert connection.receive_text() == "hello"
        for invalid in ({"Origin": WEB_ORIGIN}, headers | {"Origin": NATIVE_ORIGIN}):
            with (
                pytest.raises(WebSocketDisconnect),
                client.websocket_connect(url, headers=invalid),
            ):
                pass
