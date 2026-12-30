"""Project space operations must not enqueue model work, copy generated files or leak scope."""

import asyncio
from collections.abc import Callable
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

import httpx
import pytest
from test_project_lead import create, workspace
from test_project_wakeup import isolate_workbench as isolate_workbench

from chemistry_agent.core.auth import create_user_account


def no_model(request: httpx.Request) -> httpx.Response:
    raise AssertionError(f"unexpected model call: {request.url.path}")


def base(project: dict) -> str:
    return f"/api/projects/{project['id']}/space"


async def upload(client: httpx.AsyncClient, url: str, name: str, content: bytes) -> dict:
    result = await client.post(
        url + "/files", headers={"X-File-Name": quote(name)}, content=content
    )
    return result.raise_for_status().json()


async def test_space_revisions_pin_and_restart(settings_factory: Callable) -> None:
    settings = settings_factory(research_memory_enabled=False)
    async with workspace(settings, no_model) as (app, client):
        project = await create(client)
        url = base(project)
        other = await create(client, name="other")
        initial = (await client.get(url)).raise_for_status().json()
        assert not initial["items"] and not initial["pins"]
        assert initial["sessions"][0]["id"] == project["lead_id"]
        note = {"kind": "report", "title": "误差分析", "body": "RMSE = 4.905 meV/atom"}
        assert (await client.post(url + "/notes", json=note | {"body": " "})).status_code == 422
        for invalid in [{"session_id": other["lead_id"]}, {"run_id": str(uuid4())}]:
            assert (await client.post(url + "/notes", json=note | invalid)).status_code == 409
        saved = (
            (await client.post(url + "/notes", json=note | {"session_id": project["lead_id"]}))
            .raise_for_status()
            .json()
        )
        key = saved["id"]
        pin = {"item_id": key, "pinned": True}
        assert (await client.put(base(other) + "/pin", json=pin)).status_code == 409
        assert (await client.put(url + "/pin", json=pin)).json()["pins"] == [key]
        path = f"{url}/notes/{quote(key)}"
        edit = note | {"revision": 1, "body": "**RMSE** = 4.90 meV/atom"}
        responses = await asyncio.gather(*(client.put(path, json=edit) for _ in range(2)))
        assert sorted(r.status_code for r in responses) == [200, 409]
        assert (await client.get(base(other))).json()["items"] == []
        async with app.state.store.lock:
            for table in ("messages", "chat_requests", "runs", "attachments"):
                assert not await app.state.store._one(f"SELECT 1 FROM {table}")
    async with workspace(settings, no_model) as (_, client):
        state = (await client.get(url)).raise_for_status().json()
        assert state["pins"] == [key]
        current, old = state["items"]
        assert current["id"] == key and current["body"] == edit["body"]
        assert current["session_id"] == project["lead_id"]
        assert old["group"] == key and old["body"] == note["body"] and old["versions"] == 2
        download = (await client.get(old["download_url"])).raise_for_status()
        assert download.text == f"# {note['title']}\n\n{note['body']}\n"
        assert "-v1.md" in download.headers["content-disposition"]
        assert (
            await client.get(old["download_url"].replace(project["id"], other["id"]))
        ).status_code == 404
        project_url = url.removesuffix("/space")
        details = (await client.get(project_url + "/overview")).raise_for_status().json()
        assert details["material_revision"] == 2
        for stale in (0, 1):
            result = await client.delete(
                project_url, params={"revision": details["revision"], "materials": stale}
            )
            assert result.status_code == 409 and "资料空间" in result.text
        assert (await client.put(url + "/pin", json=pin | {"pinned": False})).json()["pins"] == []


async def test_space_files_preserve_exact_versions_and_truncated_preview(
    settings_factory: Callable,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with workspace(settings_factory(), no_model) as (app, client):
        project = await create(client)
        url = base(project)
        other = base(await create(client, name="second"))
        content = "epoch,能量/eV\n1,-15.001\n".encode()
        name = "训练.csv"
        original = await upload(client, url, name, content)
        assert await upload(client, url, name, content) == original | {"duplicate": True}
        assert not original["duplicate"]
        large = content * 14000
        updated = await upload(client, url, name, large)
        assert updated["file_id"] != original["file_id"]
        assert len(list(app.state.store.attachment_dir.iterdir())) == 2
        current, prior = (await client.get(url)).json()["items"]
        assert [current["version"], prior["version"]] == [2, 1]
        assert current["versions"] == prior["versions"] == 2
        assert current["kind"] == "data" and current["name"] == name
        assert (await client.get(prior["url"])).content == content
        short = (await client.get(current["url"])).raise_for_status()
        assert short.headers["X-Preview-Truncated"] == "1" and short.content == large[: 256 * 1024]
        assert (await client.get(current["download_url"])).content == large
        assert (await client.get(other + "/files/" + original["file_id"])).status_code == 404
        for invalid in [".env", "credentials.json", "auth.json"]:
            result = await client.post(
                url + "/files", headers={"X-File-Name": invalid}, content=b"test"
            )
            assert result.status_code == 422
        monkeypatch.setattr("chemistry_agent.projects.space.MAX_FILE_BYTES", 5)
        assert (await client.post(url + "/files", content=b"123456")).status_code == 413
        assert len(list(app.state.store.attachment_dir.iterdir())) == 2
        # A stale upload must never be served with replacement bytes of the same size.
        path = app.state.store.attachment_dir / original["file_id"]
        path.write_bytes(b"x" * len(content))
        assert (await client.get(prior["url"])).status_code == 409
        async with app.state.store.lock:
            assert not await app.state.store._one("SELECT 1 FROM session_files")
            assert not await app.state.store._one("SELECT 1 FROM messages")


async def test_directory_pin_moves_with_file_and_safe_download(
    settings_factory: Callable,
    tmp_path: Path,
) -> None:
    directory = tmp_path / "Desktop/test"
    directory.mkdir(parents=True)
    report = directory / "报告.md"
    report.write_text("# 专属报告")
    async with workspace(settings_factory(automation_enabled=True), no_model) as (_, client):
        project = await create(client, host_id="local", directory=str(directory))
        url = base(project)
        folder = (await client.get(url + "/directory")).raise_for_status().json()
        (item,) = folder["items"]
        assert item["kind"] == "report"
        pin = {"item_id": item["id"], "pinned": True}
        assert (await client.put(url + "/pin", json=pin)).json()["pins"] == [item["id"]]
        report.write_text("# 专属报告新版")
        assert (await client.get(item["url"])).status_code in (404, 409)
        newer = (await client.get(url + "/directory")).json()["items"][0]
        assert newer["id"] == item["id"]
        assert (await client.get(newer["download_url"])).content == report.read_bytes()
        assert list(directory.iterdir()) == [report]


async def test_project_space_respects_account_scope(settings_factory: Callable) -> None:
    settings = settings_factory(auth_enabled=True, cookie_secure=False)
    password = "space-fixtures-only"
    for name in ("alice", "bob"):
        await create_user_account(settings, name, password)
    async with (
        workspace(settings, no_model) as (app, alice),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as bob,
    ):
        for name, client in (("alice", alice), ("bob", bob)):
            (
                await client.post("/auth/login", json={"username": name, "password": password})
            ).raise_for_status()
        project = await create(alice)
        url = base(project)
        record = {"title": "私有", "kind": "progress", "body": "仅限当前项目"}
        (await alice.post(url + "/notes", json=record)).raise_for_status()
        original = await upload(alice, url, "item.svg", b"<svg></svg>")
        asset = url + "/files/" + original["file_id"]
        resource = (await alice.get(asset)).raise_for_status()
        assert resource.headers["content-type"] == "application/octet-stream"
        assert resource.headers["content-disposition"].startswith("attachment")
        assert (await bob.get(asset)).status_code == 404
        assert (await bob.get(url)).status_code == 404
        assert (await bob.post(url + "/notes", json=record)).status_code == 404
        assert (await bob.post(url + "/files", content=b"hi")).status_code == 404
