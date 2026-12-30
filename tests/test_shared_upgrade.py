"""A simulated Finder replacement must never mix desktop releases or start new work."""

import json
import plistlib
import sqlite3
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
import uvicorn
from chemistry_agent.api import create_app
from chemistry_agent.core.schemas import TokenUsage

from chemistry_agent import shared_upgrade
from chemistry_agent.shared_desktop import BundleUpgrade, stage_web
from chemistry_agent.shared_upgrade import installed_build, restart_legacy, retry_later


def install(contents: Path, build: str) -> None:
    """Rebuild with identical public versions, like two previews published on one day."""
    contents.mkdir(parents=True, exist_ok=True)
    values = {
        "CFBundleIdentifier": "org.chemcode.desktop",
        "CFBundleVersion": "2026.12.27",
        "ChemCodeBuildID": build,
    }
    (contents / "Info.plist").write_bytes(plistlib.dumps(values))


def test_unmarked_or_unrelated_application_is_not_an_upgrade(tmp_path: Path) -> None:
    assert not installed_build(tmp_path)
    for info in [
        {"CFBundleIdentifier": "org.chemcode.desktop", "CFBundleVersion": "2026.12.27"},
        {"CFBundleIdentifier": "other.application", "ChemCodeBuildID": "second"},
        {"CFBundleIdentifier": "org.chemcode.desktop", "ChemCodeBuildID": 100},
    ]:
        (tmp_path / "Info.plist").write_bytes(plistlib.dumps(info))
        assert not installed_build(tmp_path)


async def test_shared_pages_and_modules_stay_on_worker_build(settings_factory, tmp_path: Path):
    source = tmp_path / "bundle" / "web"
    (source / "structure").mkdir(parents=True)
    files = {
        "index.html": ["/", "/memory", "/monitor", "/research", "/settings"],
        "structure/index.html": ["/structures"],
        "settings.html": ["/settings?embed=true"],
        "terminal.html": [f"/terminal/{uuid4()}"],
        "project-dialog.mjs": ["/assets/project-dialog.mjs"],
    }
    for name in files:
        (source / name).write_text(f"first {name}")
    cached = stage_web(source, tmp_path / "server-ui")
    app = create_app(settings_factory(), web_directory=cached)
    app.state.desktop_build = "first"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        for name, urls in files.items():
            (source / name).write_text(f"second {name}")
            for url in urls:
                response = await client.get(url)
                assert response.status_code == 200 and response.text == f"first {name}", url
        assert (await client.get("/api/chat/activity")).json()["desktop_build"] == "first"
        assert (await client.get("/assets/%2e%2e/bundle/web/index.html")).status_code == 404
    assert (
        stage_web(source, tmp_path / "new-ui") / "index.html"
    ).read_text() == "second index.html"


async def test_idle_upgrade_waits_for_chat_http_and_plan_work(
    settings_factory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    contents = tmp_path / "Test.app/Contents"
    install(contents, "first")
    app = create_app(settings_factory())
    server = uvicorn.Server(uvicorn.Config(app))
    upgrade = BundleUpgrade(app, contents, installed_build(contents))
    verify = Mock(return_value=False)
    monkeypatch.setattr("chemistry_agent.shared_desktop.complete_bundle", verify)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client,
    ):
        await upgrade.check(server)
        (contents / "Info.plist").write_text('<?xml version="1.0"?><plist>')
        await upgrade.check(server)
        verify.assert_not_called()
        install(contents, "second")
        await upgrade.check(server)
        assert not server.should_exit  # Copy in progress or signature invalid.
        verify.return_value = True
        session = (await client.post("/sessions", json={})).json()["id"]
        store = app.state.store
        run, _ = await store.begin_run(session)
        await upgrade.check(server)
        assert not server.should_exit
        await store.complete_run(session, run, [], "done", [], TokenUsage())
        plans = app.state.calculation_chat.plans
        async with plans.lock(session, "plan"):
            await upgrade.check(server)
            assert not server.should_exit
        plans.summarizing = True
        await upgrade.check(server)
        assert not server.should_exit
        plans.summarizing = False
        server.server_state.tasks.add("fixture terminal")
        await upgrade.check(server)
        assert not server.should_exit
        server.server_state.tasks.clear()
        await upgrade.check(server)
        assert server.should_exit
        assert verify.call_count == 2


async def test_replacement_during_verification_and_locked_database_defer_restart(
    settings_factory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    contents = tmp_path / "Test.app/Contents"
    install(contents, "second")
    app = create_app(settings_factory())
    server = uvicorn.Server(uvicorn.Config(app))
    upgrade = BundleUpgrade(app, contents, "first")

    def replace_again(path: Path) -> bool:
        install(path, "third")
        return True

    verify = Mock(side_effect=replace_again)
    monkeypatch.setattr("chemistry_agent.shared_desktop.complete_bundle", verify)
    async with app.router.lifespan_context(app):
        await upgrade.check(server)
        assert not server.should_exit
        verify.side_effect = None
        verify.return_value = True
        with monkeypatch.context() as scoped:

            async def locked(query: str) -> None:
                raise sqlite3.OperationalError("locked")

            scoped.setattr(app.state.store, "_one", locked)
            await upgrade.check(server)
            assert not server.should_exit
        await upgrade.check(server)
        assert server.should_exit
        assert verify.call_count == 2


async def test_legacy_service_only_signals_verified_idle_launch_job(
    settings_factory, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    settings = settings_factory(database_path=tmp_path / "profile/agent.sqlite3")
    root = settings.database_path.parent
    ready = root.parent / "Chem Code Shared/ready.json"
    ready.parent.mkdir(exist_ok=True)
    manifest = {"pid": 123, "identity": "previous", "root": str(root)}
    ready.write_text(json.dumps(manifest))
    job = {
        "Label": shared_upgrade.service_label,
        "KeepAlive": True,
        "EnvironmentVariables": {"CHEM_CODE_DESKTOP_DATA": str(root)},
        "ProgramArguments": [sys.executable, "-I", "-B", "-m", "chemistry_agent.shared_desktop"],
    }
    target = f"gui/{shared_upgrade.os.getuid()}/{shared_upgrade.service_label}"
    run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout="  pid = 123\n"))
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        # Never signal a real launchd job.
        monkeypatch.setattr(shared_upgrade.subprocess, "run", run)
        assert restart_legacy(root, "obsolete", job) == 0
        assert restart_legacy(root, "previous", job | {"KeepAlive": False}) == 1
        assert restart_legacy(root, "previous", job | {"ProgramArguments": []}) == 1
        ready.write_text(json.dumps(manifest | {"build": "current"}))
        assert restart_legacy(root, "previous", job) == 0
        run.assert_not_called()
        ready.write_text(json.dumps(manifest | {"pid": 12}))
        assert restart_legacy(root, "previous", job) == 1
        ready.write_text(json.dumps(manifest))
        store = app.state.store
        async with store.transaction():
            await store.db.execute(
                "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('a','t','0','0')"
            )
            await store.db.execute(
                "INSERT INTO chat_requests(id,session_id,body,status,created_at) "
                "VALUES('r','a','{}','queued','0')"
            )
        assert restart_legacy(root, "previous", job) == retry_later
        async with store.transaction():
            await store.db.execute("UPDATE chat_requests SET status='completed' WHERE id='r'")
        assert restart_legacy(root, "previous", job) == 0
        assert [call.args[0] for call in run.call_args_list] == [
            ["/bin/launchctl", "print", target],
            ["/bin/launchctl", "print", target],
            ["/bin/launchctl", "print", target],
            ["/bin/launchctl", "kill", "SIGTERM", target],
        ]
        run.reset_mock()

        def switched(*args, **kwargs) -> subprocess.CompletedProcess:
            ready.write_text(json.dumps(manifest | {"identity": "new", "pid": 456}))
            return subprocess.CompletedProcess([], 0, stdout="pid = 123\n")

        run.side_effect = switched
        assert restart_legacy(root, "previous", job) == 0
        assert [call.args[0] for call in run.call_args_list] == [
            ["/bin/launchctl", "print", target]
        ]
